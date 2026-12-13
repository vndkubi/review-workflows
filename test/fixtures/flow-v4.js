'use strict';
const {write,sh,tmpDir}=require('../helpers');
const git=require('../../src/lib/git');
module.exports=function fixture(){
const dir=tmpDir('arw-flow-v4-');
sh(dir,['init','-q']);
const files={'Pricing':'interface Pricing { int fee(int n); }','PostMapping':'@interface PostMapping { String value(); }','PriceRule':`public class PriceRule implements Pricing {
 public int negative(int n) {
   return -1;
 }
 public int fee(int n) {
   if(n > 10) return 2;
   return 1;
 }
}`,'LedgerRepository':`public class LedgerRepository {
 public int save(int value) { return value; }
}`,'OrderController':`public class OrderController {
 private PriceRule rule = new PriceRule();
 private LedgerRepository ledgerRepository=new LedgerRepository();
 private LayerOne one=new LayerOne();
 @PostMapping("/direct")
 public int direct(int n) {
   if(n<0) return rule.negative(n);
   int value=rule.fee(n);
   return ledgerRepository.save(value);
 }
 @PostMapping("/ignore")
 public int ignore(int n) {
   rule.fee(n);
   return ledgerRepository.save(77);
 }
 @PostMapping("/guard")
 public int guard(int n) {
   if(n==10) return 0;
   return ledgerRepository.save(rule.fee(n));
 }
 @PostMapping("/deep")
 public int deep(int n) {
   return one.a(n);
 }
}`,
'LayerOne':'public class LayerOne {\n private LayerTwo two=new LayerTwo();\n public int a(int n) {\n return two.b(n);\n }\n}',
'LayerTwo':'public class LayerTwo {\n private LayerThree three=new LayerThree();\n public int b(int n) {\n return three.c(n);\n }\n}',
'LayerThree':'public class LayerThree {\n private PriceRule rule=new PriceRule();\n public int c(int n) {\n return rule.fee(n);\n }\n}'};
for(const [file,body] of Object.entries(files))write(dir,file+'.java',body+'\n');

sh(dir,['add','--',...Object.keys(files).map(x=>x+'.java')]);sh(dir,['commit','-qm','base']);const base=git.revParse(dir,'HEAD');
write(dir,'PriceRule.java',files.PriceRule.replace('> 10','>= 10').replace('return -1','return -2')+'\n');sh(dir,['commit','-qam','head']);const head=git.revParse(dir,'HEAD');

return {dir,base,head};
};
