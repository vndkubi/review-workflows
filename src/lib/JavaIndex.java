// Java call graph from javac itself (Compiler Tree API), for impact analysis.
// Run with the JDK's source launcher (Java 11+), no build step:
//   java JavaIndex.java <root> <file-list> [classpath]
// It parses and attributes the given sources (-proc:none: no annotation
// processors, nothing from the repository is executed) and prints JSON lines:
//   {"k":"type","fqn":..,"supers":[..],"file":..,"line":..}
//   {"k":"call","file":..,"line":..,"name":..,"owner":..,"params":N,"in":..}
// Only calls resolved to a type declared in the given sources are printed;
// unresolved calls (missing libraries) are left to the caller's heuristics.
import com.sun.source.tree.*;
import com.sun.source.util.*;
import javax.lang.model.element.*;
import javax.lang.model.type.*;
import javax.tools.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;

public class JavaIndex {
  static String esc(String s) {
    StringBuilder b = new StringBuilder("\"");
    for (char c : s.toCharArray()) {
      if (c == '"' || c == '\\') b.append('\\').append(c);
      else if (c < 0x20) b.append(String.format("\\u%04x", (int) c));
      else b.append(c);
    }
    return b.append('"').toString();
  }

  // The unit's path relative to the repository root, with forward slashes.
  static String relPath(Path realRoot, CompilationUnitTree u) {
    try {
      Path p = Paths.get(u.getSourceFile().toUri()).toRealPath();
      return realRoot.relativize(p).toString().replace('\\', '/');
    } catch (Exception e) {
      return u.getSourceFile().getName().replace('\\', '/');
    }
  }

  // Resolve only local variables. A missing classpath can leave callback
  // bodies unattributed, so also track declarations by lexical block.
  static class Captures extends TreePathScanner<Void,Void> {
    final Trees trees;
    final CompilationUnitTree unit;
    final String file;
    final PrintStream out;
    final Deque<Map<String,VariableTree>> scopes = new ArrayDeque<>();

    Captures(Trees trees, CompilationUnitTree unit, String file, PrintStream out) {
      this.trees = trees;
      this.unit = unit;
      this.file = file;
      this.out = out;
    }
    long pos(Tree t) { return trees.getSourcePositions().getStartPosition(unit,t); }
    long line(Tree t) { return unit.getLineMap().getLineNumber(pos(t)); }
    String method(MethodInvocationTree call) {
      ExpressionTree s = call.getMethodSelect();
      return s instanceof MemberSelectTree ? ((MemberSelectTree)s).getIdentifier().toString() : s.toString();
    }
    @Override public Void visitBlock(BlockTree block, Void v) {
      scopes.push(new HashMap<>());
      super.visitBlock(block,v);
      scopes.pop();
      return null;
    }
    @Override public Void visitVariable(VariableTree node, Void v) {
      if (!scopes.isEmpty() && getCurrentPath().getParentPath().getLeaf() instanceof BlockTree)
        scopes.peek().put(node.getName().toString(),node);
      return super.visitVariable(node,v);
    }
    @Override public Void visitIdentifier(IdentifierTree id, Void v) {
      String name = id.getName().toString();
      VariableTree local = null;
      for (Map<String,VariableTree> scope : scopes) {
        local = scope.get(name);
        if (local != null) break;
      }
      if (local == null || pos(local) < 0 || pos(id) <= pos(local)) return null;
      ExpressionTree init = local.getInitializer();
      boolean sync = init instanceof MethodInvocationTree && method((MethodInvocationTree)init).equals("synchronizedList");
      if (!sync && !(init instanceof NewClassTree)) return null;
      TreePath parent = getCurrentPath().getParentPath();
      Tree use = parent.getLeaf();
      boolean read = use instanceof MethodInvocationTree && ((MethodInvocationTree)use).getArguments().contains(id);
      boolean write = use instanceof MemberReferenceTree && ((MemberReferenceTree)use).getName().contentEquals("add")
        || use instanceof MemberSelectTree && ((MemberSelectTree)use).getIdentifier().contentEquals("add")
          && parent.getParentPath().getLeaf() instanceof MethodInvocationTree;
      if (!read && !write) return null;
      Element symbol = trees.getElement(getCurrentPath());
      if (symbol instanceof VariableElement && trees.getTree(symbol) != local) return null;
      if (pos(id) < 0) return null;
      String operator = "";
      long launch = 0;
      boolean serial = false;
      Tree child = id;
      for (TreePath p = parent; p != null; p = p.getParentPath()) {
        Tree t = p.getLeaf();
        if (t instanceof MethodTree || t instanceof ClassTree) {
          if (pos(local) < pos(t)) return null;
          break;
        }
        if (t instanceof MethodInvocationTree) {
          MethodInvocationTree call = (MethodInvocationTree)t;
          String op = method(call);
          if (call.getArguments().contains(child) && (op.equals("flatMap") || op.equals("concatMap"))) {
            operator = op;
            launch = unit.getLineMap().getLineNumber(trees.getSourcePositions().getEndPosition(unit,call.getMethodSelect())-1);
            serial = op.equals("flatMap") && call.getArguments().size() > 1 && call.getArguments().get(1).toString().equals("1");
            break;
          }
        }
        child = t;
      }
      if (write && operator.isEmpty()) return null;
      out.println("{\"k\":\"causal\",\"file\":"+esc(file)+",\"symbol\":"+esc(name)+",\"key\":"+pos(local)
        +",\"declaration\":"+line(local)+",\"line\":"+line(id)+",\"write\":"+write
        +",\"operator\":"+esc(operator)+",\"launch\":"+launch+",\"sync\":"+sync+",\"serial\":"+serial+"}");
      return null;
    }
  }

  // Compiler-attributed, method-local IR. Only emit identifiers, positions and
  // numeric constants. Never serialize a method body or a string literal.
  static class Semantic extends TreePathScanner<Void,Void> {
    final Trees trees;
    final CompilationUnitTree unit;
    final String file;
    final PrintStream out;
    final javax.lang.model.util.Types types;
    final javax.lang.model.util.Elements elements;
    final IdentityHashMap<Tree,Integer> ids = new IdentityHashMap<>();
    final Deque<Integer> parents = new ArrayDeque<>();
    String method = "", owner = "", allocation = "", enclosing = "", creationType = "";
    int creationPos = -1;
    int serial;
    Semantic(JavacTask task, Trees t, CompilationUnitTree u, String f, PrintStream o) {
      trees=t; unit=u; file=f; out=o;
      types=task.getTypes(); elements=task.getElements();
    }
    long pos(Tree t) { return trees.getSourcePositions().getStartPosition(unit,t); }
    int id(Tree t) { return t == null ? 0 : ids.computeIfAbsent(t,k->++serial); }
    String refs(List<? extends Tree> list) {
      StringJoiner j=new StringJoiner(",","[","]");
      for(Tree t:list) j.add(Integer.toString(id(t)));
      return j.toString();
    }
    String signature(Element e) {
      if (!(e instanceof ExecutableElement)) return "";
      ExecutableElement m=(ExecutableElement)e;
      StringJoiner params=new StringJoiner(",");
      for(VariableElement v:m.getParameters()) params.add(types.erasure(v.asType()).toString());
      return e.getEnclosingElement()+"#"+m.getSimpleName()+"("+params+")";
    }
    String field(String k,Object v) {
      return ","+esc(k)+":"+(v instanceof String ? esc((String)v) : String.valueOf(v));
    }
    String variable(Element e) {
      if (!(e instanceof VariableElement)) return "";
      Tree t=trees.getTree(e);
      if (e.getKind()==ElementKind.FIELD) return e.getEnclosingElement()+"."+e.getSimpleName();
      return t==null ? "" : e.getSimpleName()+"@"+pos(t);
    }
    boolean isType(TypeMirror mirror,String name) {
      TypeElement e=elements.getTypeElement(name);
      return e!=null && mirror!=null && mirror.getKind()==TypeKind.DECLARED &&
        types.isSubtype(types.erasure(mirror),types.erasure(e.asType()));
    }
    String methodFields(Element e,ExpressionTree receiver,TreePath path) {
      String sig=signature(e);
      if (sig.isEmpty()) return "";
      TypeMirror r=receiver==null ? null : trees.getTypeMirror(new TreePath(path,receiver));
      String family=isType(r,"java.util.Collection")?"collection":isType(r,"java.util.Map")?"map":
        isType(r,"java.lang.AutoCloseable")?"resource":"";
      return field("target",sig)+field("owner",e.getEnclosingElement().toString())+
        field("receiverType",r==null?"":r.toString())+field("family",family)+
        field("returns",((ExecutableElement)e).getReturnType().toString())+
        field("staticCall",e.getModifiers().contains(Modifier.STATIC));
    }
    @Override public Void scan(Tree t,Void v) {
      if(t==null) return null;
      if(t instanceof AnnotationTree || t instanceof ModifiersTree) return null;
      if(t instanceof ClassTree) {
        String saved=method, savedOwner=owner, savedAllocation=allocation, savedEnclosing=enclosing, savedType=creationType;
        int savedPos=creationPos; creationType=""; creationPos=-1;
        TreePath parent=getCurrentPath();
        Element type=trees.getElement(new TreePath(parent,t));
        allocation=""; enclosing=method;
        if(parent.getLeaf() instanceof NewClassTree) {
          NewClassTree creation=(NewClassTree)parent.getLeaf();
          Element superType=trees.getElement(new TreePath(parent,creation.getIdentifier()));
          creationType=superType instanceof TypeElement ? ((TypeElement)superType).getQualifiedName().toString() : "";
          creationPos=(int)pos(creation);
          TreePath site=parent.getParentPath();
          Tree lhs=site.getLeaf() instanceof AssignmentTree ? ((AssignmentTree)site.getLeaf()).getVariable() : null;
          TreePath dest=lhs!=null ? new TreePath(site,lhs) : site.getLeaf() instanceof VariableTree ? site : null;
          if(dest!=null) allocation=variable(trees.getElement(dest)).replaceFirst("@[0-9]+$","");
          // A nested initializer already contains its owner's complete path.
          // Append only the local context, or its size doubles at every level.
          String local=enclosing;
          if(local.startsWith("?"+savedOwner+"#")) local=local.substring(savedOwner.length()+1);
          else if(local.startsWith(savedOwner+"#")) local=local.substring(savedOwner.length());
          owner=savedOwner+"$anonymous["+local.replace('#','.')+":"+allocation+"]";
        } else owner=type instanceof TypeElement ? ((TypeElement)type).getQualifiedName().toString() : "";
        method=""; super.scan(t,v);
        method=saved; owner=savedOwner; allocation=savedAllocation; enclosing=savedEnclosing; creationType=savedType; creationPos=savedPos; return null;
      }
      // Source-only execution contexts. A synthetic root owns the original subtree.
      if(method.isEmpty() && getCurrentPath().getLeaf() instanceof ClassTree && pos(t)>=0 &&
          (t instanceof BlockTree || (t instanceof VariableTree && ((VariableTree)t).getInitializer()!=null))) {
        VariableTree var=t instanceof VariableTree ? (VariableTree)t : null;
        boolean stat=var!=null ? var.getModifiers().getFlags().contains(Modifier.STATIC) : ((BlockTree)t).isStatic();
        boolean anon=((ClassTree)getCurrentPath().getLeaf()).getSimpleName().length()==0;
        String kind=var!=null?"FIELD_INITIALIZER":stat?"STATIC_INITIALIZER":anon?"ANONYMOUS_INITIALIZER":"INSTANCE_INITIALIZER";
        method=(owner.isEmpty()||anon&&allocation.isEmpty()?"?":"")+owner+"#<"+kind+(var==null?"":":"+var.getName())+">()";
        int root=++serial;
        long end=trees.getSourcePositions().getEndPosition(unit,t);
        out.println("{\"k\":\"ir\",\"kind\":\"METHOD\",\"params\":[],\"parent\":0"+field("file",file)+
          field("id",root)+field("method",method)+field("context",kind)+field("body",id(t))+
          field("instance",anon?allocation:owner+(stat?"#static":"#this"))+field("enclosing",enclosing)+
          field("creationType",creationType)+field("creationPos",creationPos)+field("ownerType",owner)+field("isStatic",stat)+
          field("pos",pos(t))+field("line",unit.getLineMap().getLineNumber(pos(t)))+
          field("end",unit.getLineMap().getLineNumber(Math.max(pos(t),end-1)))+"}");
        parents.push(root); scan(t,v); parents.pop(); method=""; return null;
      }
      boolean decl=t instanceof MethodTree;
      if(!decl && method.isEmpty()) return super.scan(t,v);
      if(pos(t)<0) return null;
      TreePath path=new TreePath(getCurrentPath(),t);
      String previous=method;
      String extra="";
      if(decl) {
        MethodTree m=(MethodTree)t;
        // Keep interface and abstract signatures for pinned method lookup.
        // A null body uses the existing zero reference and produces no CFG.
        Element e=trees.getElement(path);
        method=signature(e);
        if(method.isEmpty()) method="?"+m.getName()+"@"+pos(t);
        extra=",\"params\":"+refs(m.getParameters())+field("body",id(m.getBody()))+
          field("ownerType",owner)+field("isPublic",m.getModifiers().getFlags().contains(Modifier.PUBLIC))+
          field("isStatic",m.getModifiers().getFlags().contains(Modifier.STATIC))+field("context",m.getReturnType()==null?"CONSTRUCTOR":"METHOD")+field("instance",allocation.isEmpty()?owner+"#this":allocation);
      } else if(t instanceof VariableTree || t instanceof IdentifierTree || t instanceof MemberSelectTree) {
        Element e=trees.getElement(path);
        String key=variable(e);
        if(!key.isEmpty()) extra+=field("key",key);
        if(e!=null && e.getKind()==ElementKind.FIELD) extra+=field("member",true)+field("fieldType",e.asType().toString())+field("staticField",e.getModifiers().contains(Modifier.STATIC));
        if(t instanceof IdentifierTree && (key.isEmpty()||((IdentifierTree)t).getName().contentEquals("this")||((IdentifierTree)t).getName().contentEquals("super"))) extra+=field("ident",((IdentifierTree)t).getName().toString());
        if(e!=null && e.getKind()==ElementKind.ENUM_CONSTANT) extra+=field("enumName",e.getEnclosingElement()+"."+e.getSimpleName());
        if(e instanceof VariableElement && ((VariableElement)e).getConstantValue() instanceof Long) extra+=field("value",((VariableElement)e).getConstantValue().toString());
        Object c=e instanceof VariableElement ? ((VariableElement)e).getConstantValue():null;
        if(c instanceof Integer || c instanceof Short || c instanceof Byte || c instanceof Boolean) extra+=field("value",c);
        if(t instanceof VariableTree) extra+=field("init",id(((VariableTree)t).getInitializer()))+field("declType",e==null?"":e.asType().toString());
        if(t instanceof MemberSelectTree) extra+=field("receiver",id(((MemberSelectTree)t).getExpression()))+field("spelling",((MemberSelectTree)t).getIdentifier().toString());
      } else if(t instanceof LiteralTree) {
        Object c=((LiteralTree)t).getValue();
        if(c instanceof Integer || c instanceof Boolean) extra=field("value",c);
        if(c instanceof Long) extra=field("value",c.toString());
        if(c instanceof Float || c instanceof Double) extra=field("constant",c.toString());
        if(c instanceof Character) extra=field("constant",(int)(Character)c);
        if(c instanceof String) {
          try {extra=field("literalHash",Base64.getEncoder().encodeToString(java.security.MessageDigest.getInstance("SHA-256").digest(((String)c).getBytes(StandardCharsets.UTF_8))));}
          catch(java.security.NoSuchAlgorithmException ex){throw new IllegalStateException(ex);}
        }
      } else if(t instanceof MethodInvocationTree) {
        MethodInvocationTree call=(MethodInvocationTree)t;
        ExpressionTree sel=call.getMethodSelect();
        ExpressionTree receiver=sel instanceof MemberSelectTree ? ((MemberSelectTree)sel).getExpression():null;
        String name=sel instanceof MemberSelectTree ? ((MemberSelectTree)sel).getIdentifier().toString():sel.toString();
        extra=field("name",name)+field("receiver",id(receiver))+",\"args\":"+refs(call.getArguments())+
          methodFields(trees.getElement(path),receiver,new TreePath(path,sel));
        Element callee=trees.getElement(path);
        if(callee!=null && (callee.getModifiers().contains(Modifier.FINAL)||callee.getModifiers().contains(Modifier.PRIVATE)||
            callee.getEnclosingElement()!=null && callee.getEnclosingElement().getModifiers().contains(Modifier.FINAL))) extra+=field("exactDispatch",true);
      } else if(t instanceof MemberReferenceTree) {
        MemberReferenceTree ref=(MemberReferenceTree)t;
        ExpressionTree receiver=ref.getQualifierExpression();
        extra=field("name",ref.getName().toString())+field("receiver",id(receiver))+",\"args\":[]"+
          methodFields(trees.getElement(path),receiver,path);
      } else if(t instanceof CompoundAssignmentTree) {
        CompoundAssignmentTree a=(CompoundAssignmentTree)t;
        extra=field("left",id(a.getVariable()))+field("right",id(a.getExpression()));
      } else if(t instanceof AssignmentTree) {
        AssignmentTree a=(AssignmentTree)t;
        extra=field("left",id(a.getVariable()))+field("right",id(a.getExpression()));
      } else if(t instanceof IfTree) {
        IfTree a=(IfTree)t;
        extra=field("condition",id(a.getCondition()))+field("yes",id(a.getThenStatement()))+field("no",id(a.getElseStatement()));
      } else if(t instanceof ConditionalExpressionTree) {
        ConditionalExpressionTree a=(ConditionalExpressionTree)t;
        extra=field("condition",id(a.getCondition()))+field("yes",id(a.getTrueExpression()))+field("no",id(a.getFalseExpression()));
      } else if(t instanceof TryTree) {
        TryTree a=(TryTree)t;
        extra=field("body",id(a.getBlock()))+field("cleanup",id(a.getFinallyBlock()))+",\"handlers\":"+refs(a.getCatches());
      } else if(t instanceof BinaryTree) {
        BinaryTree a=(BinaryTree)t;
        extra=field("left",id(a.getLeftOperand()))+field("right",id(a.getRightOperand()));
      } else if(t instanceof NewClassTree) {
        Element e=trees.getElement(path);
        NewClassTree creation=(NewClassTree)t;
        if(creation.getClassBody()!=null)extra+=field("anonymous",true);
        extra+=",\"args\":"+refs(creation.getArguments())+field("target",signature(e));
        extra+=field("type",creation.getClassBody()!=null ? creation.getIdentifier().toString() : e==null?"":e.getEnclosingElement().toString());
        if(e!=null && isType(e.getEnclosingElement().asType(),"java.lang.AutoCloseable"))
          extra+=field("resource",true);
      }
      long end=trees.getSourcePositions().getEndPosition(unit,t);
      out.println("{\"k\":\"ir\""+field("file",file)+field("method",method)+field("id",id(t))+
        field("parent",decl||parents.isEmpty()?0:parents.peek())+field("kind",t.getKind().name())+
        field("pos",pos(t))+field("line",unit.getLineMap().getLineNumber(pos(t)))+
        field("end",unit.getLineMap().getLineNumber(Math.max(pos(t),end-1)))+extra+"}");
      parents.push(id(t));
      super.scan(t,v);
      parents.pop();
      method=previous;
      return null;
    }
  }

  // PrintStream swallows IOExceptions. Enforce the cap before writing.
  static final class LimitedOutput extends OutputStream {
    private final OutputStream sink = new FileOutputStream(FileDescriptor.out);
    private long remaining;
    LimitedOutput(long limit) { remaining = limit; }
    private void reserve(int n) {
      if (n > remaining) System.exit(42);
      remaining -= n;
    }
    public void write(int b) throws IOException { reserve(1); sink.write(b); }
    public void write(byte[] b, int off, int len) throws IOException {
      reserve(len);
      sink.write(b, off, len);
    }
    public void flush() throws IOException { sink.flush(); }
  }

  public static void main(String[] args) throws Exception {
    Path root = Paths.get(args[0]).toAbsolutePath();
    List<String> rels = Files.readAllLines(Paths.get(args[1]), StandardCharsets.UTF_8);
    String cp = args.length > 2 ? args[2] : "";
    JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
    if (compiler == null) {
      System.err.println("no system Java compiler (a JRE without javac?)");
      System.exit(3);
    }
    StandardJavaFileManager fm = compiler.getStandardFileManager(null, null, StandardCharsets.UTF_8);
    List<File> files = new ArrayList<>();
    for (String r : rels) {
      if (!r.isEmpty()) files.add(root.resolve(r).toFile());
    }
    Path realRoot = root.toRealPath();
    List<String> options = new ArrayList<>(Arrays.asList("-proc:none", "-implicit:none", "-nowarn", "-Xlint:none", "-Xmaxerrs", "100000"));
    if (!cp.isEmpty()) { options.add("-classpath"); options.add(cp); }
    DiagnosticCollector<JavaFileObject> diags = new DiagnosticCollector<>();
    JavacTask task = (JavacTask) compiler.getTask(null, fm, diags, options, null, fm.getJavaFileObjectsFromFiles(files));
    Iterable<? extends CompilationUnitTree> units = task.parse();
    // Errors reported by parsing alone are syntax this JDK cannot read (a
    // newer language level, `_` as a name in old code...): one line per file.
    List<Diagnostic<? extends JavaFileObject>> parseErrors = new ArrayList<>(diags.getDiagnostics());
    try { task.analyze(); } catch (Throwable t) { System.err.println("analyze: " + t); }
    Trees trees = Trees.instance(task);
    long limit = args.length > 6 ? Long.parseLong(args[6]) : Long.MAX_VALUE;
    PrintStream out = new PrintStream(new LimitedOutput(limit), true, "UTF-8");
    Set<String> reported = new HashSet<>();
    for (Diagnostic<? extends JavaFileObject> d : parseErrors) {
      if (d.getKind() != Diagnostic.Kind.ERROR || d.getSource() == null) continue;
      String rel;
      try { rel = realRoot.relativize(Paths.get(d.getSource().toUri()).toRealPath()).toString().replace('\\', '/'); }
      catch (Exception e) { rel = d.getSource().getName(); }
      if (!reported.add(rel)) continue;
      out.println("{\"k\":\"parse_error\",\"file\":" + esc(rel) + ",\"line\":" + d.getLineNumber() + ",\"msg\":" + esc(d.getMessage(Locale.ROOT).split("\n")[0]) + "}");
    }
    Set<String> declared = new HashSet<>();
    List<CompilationUnitTree> all = new ArrayList<>();
    for (CompilationUnitTree u : units) all.add(u);
    // Pass 1: types declared in these sources, with their supertypes.
    for (CompilationUnitTree u : all) {
      String rel = relPath(realRoot, u);
      new TreePathScanner<Void, Void>() {
        @Override public Void visitClass(ClassTree node, Void v) {
          Element e = trees.getElement(getCurrentPath());
          if (e instanceof TypeElement) {
            TypeElement t = (TypeElement) e;
            declared.add(t.getQualifiedName().toString());
            List<String> supers = new ArrayList<>();
            List<TypeMirror> ms = new ArrayList<>(t.getInterfaces());
            ms.add(t.getSuperclass());
            for (TypeMirror m : ms) {
              if (m instanceof DeclaredType) supers.add(((TypeElement) ((DeclaredType) m).asElement()).getQualifiedName().toString());
            }
            long line = u.getLineMap().getLineNumber(trees.getSourcePositions().getStartPosition(u, node));
            StringBuilder s = new StringBuilder();
            for (String x : supers) s.append(s.length() == 0 ? "" : ",").append(esc(x));
            out.println("{\"k\":\"type\",\"fqn\":" + esc(t.getQualifiedName().toString()) + ",\"supers\":[" + s + "],\"file\":" + esc(rel) + ",\"line\":" + line + "}");
          }
          return super.visitClass(node, v);
        }
      }.scan(new TreePath(u), null);
    }
    // Pass 2: calls (and method references) resolved to those types.
    for (CompilationUnitTree u : all) {
      String rel = relPath(realRoot, u);
      if (args.length > 4 && args[4].equals("causal")) new Captures(trees,u,rel,out).scan(new TreePath(u),null);
      if (args.length > 5 && args[5].equals("semantic")) new Semantic(task,trees,u,rel,out).scan(new TreePath(u),null);
      if (args.length > 3 && args[3].equals("facts")) new TreePathScanner<Void,Void>() {
        final Map<String,String> imports = new HashMap<>();
        @Override public Void visitImport(ImportTree i, Void v) {
          String n = i.getQualifiedIdentifier().toString();
          if (!i.isStatic()) imports.put(n.substring(n.lastIndexOf('.') + 1), n);
          return null;
        }
        String qualify(String n) { return imports.getOrDefault(n, n); }
        @Override public Void visitMethod(MethodTree method, Void v) {
          if (method.getReturnType() == null) {
            for (VariableTree parameter : method.getParameters()) {
              // Constructor parameters are candidates even without @Inject.
              if (parameter.getModifiers().getAnnotations().isEmpty()) {
                String type = qualify(parameter.getType().toString());
                if (!type.isEmpty() && !type.startsWith("java.")) {
                  Element e = trees.getElement(getCurrentPath().getParentPath());
                  if (e instanceof TypeElement) {
                    long p = trees.getSourcePositions().getStartPosition(u, parameter);
                    if (p >= 0) out.println("{\"k\":\"fact\",\"source\":\"constructor\",\"name\":\"constructor\",\"file\":"+esc(rel)
                      +",\"owner\":"+esc(((TypeElement)e).getQualifiedName().toString())+",\"type\":"+esc(type)
                      +",\"line\":"+u.getLineMap().getLineNumber(p)+",\"variable\":"+esc(parameter.getName().toString())+"}");
                  }
                }
              }
            }
          }
          return super.visitMethod(method,v);
        }
        void fact(Tree node, String source, String name, String receiver, String argsText) {
          long pos = trees.getSourcePositions().getStartPosition(u, node);
          if (pos < 0) return;
          String owner = "", method = "", variable = "", type = "", annotations = "";
          for (TreePath p = getCurrentPath(); p != null; p = p.getParentPath()) {
            Tree t = p.getLeaf();
            if (t instanceof VariableTree && variable.isEmpty()) {
              VariableTree field = (VariableTree)t;
              variable = field.getName().toString();
              type = String.valueOf(field.getType());
              for (AnnotationTree a : field.getModifiers().getAnnotations())
                annotations += qualify(a.getAnnotationType().toString()) + " ";
            }
            if (t instanceof MethodTree && method.isEmpty()) method = ((MethodTree)t).getName().toString();
            if (t instanceof ClassTree) {
              Element el = trees.getElement(p);
              owner = el instanceof TypeElement ? ((TypeElement)el).getQualifiedName().toString() : ((ClassTree)t).getSimpleName().toString();
              break;
            }
          }
          String param = type.contains("<") ? type.substring(type.indexOf('<')+1).replaceFirst(">$","") : "";
          if (name.endsWith(".EventListener") || name.endsWith(".TransactionalEventListener")) {
            for (TreePath p = getCurrentPath(); p != null; p = p.getParentPath()) {
              if (!(p.getLeaf() instanceof MethodTree)) continue;
              List<? extends VariableTree> parameters = ((MethodTree)p.getLeaf()).getParameters();
              if (parameters.size() == 1) type = parameters.get(0).getType().toString();
              break;
            }
          }
          out.println("{\"k\":\"fact\",\"file\":"+esc(rel)+",\"line\":"+u.getLineMap().getLineNumber(pos)
            +",\"owner\":"+esc(owner)+",\"method\":"+esc(method)+",\"variable\":"+esc(variable)
            +",\"type\":"+esc(qualify(type.replaceFirst("<.*","")))+",\"param\":"+esc(qualify(param))
            +",\"annotations\":"+esc(annotations.trim())+",\"source\":"+esc(source)
            +",\"name\":"+esc(name)+",\"receiver\":"+esc(receiver)+",\"args\":"+esc(argsText)+"}");
        }
        @Override public Void visitAnnotation(AnnotationTree a, Void v) {
          String name = qualify(a.getAnnotationType().toString());
          Element el = trees.getElement(new TreePath(getCurrentPath(), a.getAnnotationType()));
          if (el instanceof TypeElement && el.asType().getKind() != TypeKind.ERROR) name = ((TypeElement)el).getQualifiedName().toString();
          String value = name.matches(".*\\.(Path|WebServlet|ApplicationPath|TransactionAttribute|TransactionManagement|Transactional|Observes|Named|Qualifier|RequestMapping|GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|JmsListener|KafkaListener|Interceptors|Schedule)") ? a.getArguments().toString() : "";
          fact(a, "annotation", name, "", value.substring(0, Math.min(300, value.length())));
          return super.visitAnnotation(a, v);
        }
        @Override public Void visitMethodInvocation(MethodInvocationTree call, Void v) {
          if (call.getMethodSelect() instanceof MemberSelectTree) {
            MemberSelectTree sel = (MemberSelectTree)call.getMethodSelect();
            String name = sel.getIdentifier().toString();
            if (name.matches("fire|fireAsync|publishEvent|send|commit|rollback|setAutoCommit|persist|merge|save|executeUpdate|createNamedQuery|submit|schedule|scheduleAtFixedRate|execute|lock|unlock|registerSynchronization|sendEmail")) {
              String receiver = sel.getExpression().toString();
              String hint = "";
              if (!call.getArguments().isEmpty()) {
                ExpressionTree first = call.getArguments().get(0);
                if (name.equals("publishEvent") && first instanceof NewClassTree)
                  hint = qualify(((NewClassTree)first).getIdentifier().toString());
                if (name.equals("send") && first instanceof LiteralTree && call.getArguments().size() > 1) {
                  Object value = ((LiteralTree)first).getValue();
                  if (value instanceof String && ((String)value).matches("[\\w./:-]{1,128}")) hint = (String)value;
                }
              }
              if (receiver.matches("[\\w$.]+")) fact(call, "invocation", name, receiver.replaceFirst("^this\\.", ""), hint);
            }
          }
          return super.visitMethodInvocation(call, v);
        }
      }.scan(new TreePath(u), null);
      new TreePathScanner<Void, Void>() {
        // pos: where the method's name ends, so a call spread over lines is
        // reported on the line of its name (as a text search would find it).
        void emit(long pos) {
          Element e = trees.getElement(getCurrentPath());
          if (!(e instanceof ExecutableElement)) return;
          Element owner = e.getEnclosingElement();
          if (!(owner instanceof TypeElement)) return;
          String ofqn = ((TypeElement) owner).getQualifiedName().toString();
          if (!declared.contains(ofqn)) return;
          long line = u.getLineMap().getLineNumber(Math.max(0, pos - 1));
          String in = "";
          for (TreePath p = getCurrentPath(); p != null; p = p.getParentPath()) {
            if (p.getLeaf() instanceof MethodTree) { in = ((MethodTree) p.getLeaf()).getName().toString(); break; }
          }
          String name = e.getKind() == ElementKind.CONSTRUCTOR ? "<init>" : e.getSimpleName().toString();
          out.println("{\"k\":\"call\",\"file\":" + esc(rel) + ",\"line\":" + line + ",\"name\":" + esc(name) + ",\"owner\":" + esc(ofqn) + ",\"params\":" + ((ExecutableElement) e).getParameters().size() + ",\"in\":" + esc(in) + "}");
        }
        @Override public Void visitMethodInvocation(MethodInvocationTree node, Void v) {
          emit(trees.getSourcePositions().getEndPosition(u, node.getMethodSelect()));
          return super.visitMethodInvocation(node, v);
        }
        @Override public Void visitMemberReference(MemberReferenceTree node, Void v) {
          emit(trees.getSourcePositions().getEndPosition(u, node));
          return super.visitMemberReference(node, v);
        }
      }.scan(new TreePath(u), null);
    }
    if (out.checkError()) System.exit(43);
  }
}
