import java.io.*;
import java.nio.charset.StandardCharsets;
import java.net.URI;
import java.util.*;
import javax.tools.*;
import javax.lang.model.element.Modifier;
import com.sun.source.tree.*;
import com.sun.source.util.*;
// Parse only. Never attribute symbols, load project classes or run processors.
class BranchImports {
  static void skip(String name){System.out.println(name+"\terror\t0\tunsupported");}
  static class Source extends SimpleJavaFileObject {
      final String text;
      Source(int i, String s){super(URI.create("mem:///Input"+i+".java"),Kind.SOURCE);text=s;}
      public CharSequence getCharContent(boolean errors){return text;}
  }
  public static void main(String[] args)throws Exception{
    DataInputStream in=new DataInputStream(System.in);
    List<Source> src=new ArrayList<>();
    int count=in.readInt();
    for(int i=0;i<count;i++)src.add(new Source(i,new String(in.readNBytes(in.readInt()),StandardCharsets.UTF_8)));
    JavaCompiler compiler=ToolProvider.getSystemJavaCompiler();
    DiagnosticCollector<JavaFileObject> diagnostics=new DiagnosticCollector<>();
    JavacTask job=(JavacTask)compiler.getTask(null,null,diagnostics,List.of("-proc:none","-implicit:none"),null,src);
    Trees trees=Trees.instance(job);
    for(CompilationUnitTree cu:job.parse()){
      String name=cu.getSourceFile().getName();
      System.out.println(name+"\tfile\t0\t-");
      if(cu.getPackageName()==null){skip(name);continue;}
      String raw=cu.getSourceFile().getCharContent(true).toString();
      if(raw.contains("\\u")||raw.replace("\r\n","\n").contains("\r")){skip(name);continue;}
      SourcePositions pos=trees.getSourcePositions();
      for(Tree t:cu.getTypeDecls())if(t instanceof ClassTree && ((ClassTree)t).getModifiers().getFlags().contains(Modifier.PUBLIC)){
        ClassTree c=(ClassTree)t;
        int start=(int)pos.getEndPosition(cu,c.getModifiers());
        int end=(int)pos.getEndPosition(cu,c);
        if(start<0||end<=start)continue;
        String trivia="(?:\\s++|/\\*.*?\\*/|//[^\\n]*+\\n)++";
        java.util.regex.Matcher m=java.util.regex.Pattern.compile("(?s)\\A(?:"+trivia+")?@?(?:class|enum|interface|record)"+trivia+"("+java.util.regex.Pattern.quote(c.getSimpleName().toString())+")(?!\\p{javaJavaIdentifierPart})").matcher(raw).region(start,end);
        if(!m.lookingAt()){skip(name);continue;}
        System.out.println(name+"\ttype\t"+cu.getLineMap().getLineNumber(m.start(1))+"\t"+cu.getPackageName()+"."+c.getSimpleName());
      }
      // Suppress ambiguous names across the whole file, even in unrelated scopes.
      Set<String> imports=new HashSet<>(), hidden=new HashSet<>();
      for(ImportTree t:cu.getImports())if(!t.isStatic()&&t.getQualifiedIdentifier() instanceof MemberSelectTree){
        String id=((MemberSelectTree)t.getQualifiedIdentifier()).getIdentifier().toString();
        if(!id.equals("*")&&!imports.add(id))hidden.add(id);
      }
      Set<String> variables=new HashSet<>(), used=new HashSet<>();
      new TreeScanner<Void,Void>(){
        public Void visitVariable(VariableTree t,Void v){variables.add(t.getName().toString());return super.visitVariable(t,v);}
        public Void visitClass(ClassTree t,Void v){hidden.add(t.getSimpleName().toString());return super.visitClass(t,v);}
        public Void visitTypeParameter(TypeParameterTree t,Void v){hidden.add(t.getName().toString());return super.visitTypeParameter(t,v);}
      }.scan(cu.getTypeDecls(),null);
      imports.removeAll(hidden);
      // A qualifier can also be an inherited field. Report syntax, never binding.
      new TreePathScanner<Void,Void>(){
        public Void visitPackage(PackageTree t,Void v){return null;}
        public Void visitImport(ImportTree t,Void v){return null;}
        public Void visitIdentifier(IdentifierTree t,Void v){
          String id=t.getName().toString();
          if(!imports.contains(id))return null;
          Tree p=getCurrentPath().getParentPath().getLeaf();
          boolean type=p instanceof VariableTree&&((VariableTree)p).getType()==t
            ||p instanceof MethodTree&&((MethodTree)p).getReturnType()==t
            ||p instanceof NewClassTree&&((NewClassTree)p).getIdentifier()==t
            ||p instanceof ParameterizedTypeTree||p instanceof ArrayTypeTree
            ||p instanceof TypeCastTree&&((TypeCastTree)p).getType()==t
            ||p instanceof AnnotationTree&&((AnnotationTree)p).getAnnotationType()==t
            ||p instanceof MemberSelectTree&&((MemberSelectTree)p).getIdentifier().contentEquals("class")
            ||p instanceof ClassTree&&(((ClassTree)p).getExtendsClause()==t||((ClassTree)p).getImplementsClause().contains(t));
          int offset=(int)pos.getStartPosition(cu,t);
          boolean dot=!type&&p instanceof MemberSelectTree&&((MemberSelectTree)p).getExpression()==t&&!variables.contains(id);
          if((type||dot)&&offset>=0&&raw.startsWith(id,offset)&&pos.getEndPosition(cu,t)==offset+id.length()&&used.add((type?"T":"D")+id))
            System.out.println(name+(type?"\tuse\t":"\tdot\t")+cu.getLineMap().getLineNumber(offset)+"\t"+id);
          return null;
        }
      }.scan(cu,null);
      for(ImportTree t:cu.getImports())if(!t.isStatic()&&!t.getQualifiedIdentifier().toString().endsWith(".*")){
        long line=cu.getLineMap().getLineNumber(trees.getSourcePositions().getStartPosition(cu,t));
        System.out.println(name+"\timport\t"+line+"\t"+t.getQualifiedIdentifier());
      }
    }
    for(Diagnostic<? extends JavaFileObject> error:diagnostics.getDiagnostics())if(error.getKind()==Diagnostic.Kind.ERROR)
      System.out.println(error.getSource().getName()+"\terror\t"+error.getLineNumber()+"\t"+error.getCode());
  }
}
