import {type Answers,requireThat} from './store';

const choices:Record<string,string[]> = {
 customLayout:['top','center','bottom'],
 customHierarchy:['compact','balanced','display'],
 customSpacing:['tight','comfortable','roomy'],
 customCtaShape:['square','rounded','pill'],
 customCtaPosition:['after-copy','bottom'],
 customAlign:['left','center']
};
const colors=['customBackground','customButton'];
const limits:Record<string,number>={customHeadline:160,customSupporting:360};
export const designKeys=[...Object.keys(choices),...colors,...Object.keys(limits)];
export function cleanLayout(a:Answers){
 for(const k of Object.keys(a)){
  if(!k.startsWith('custom')||k==='custom')continue;
  if(a.style!=='custom'||!designKeys.includes(k)||!a[k]){delete a[k];continue;}
  if(choices[k])requireThat(choices[k].includes(a[k]),'Choose an available layout option.');
  if(colors.includes(k))requireThat(/^#[a-f0-9]{6}$/.test(a[k]),'Choose a valid design color.');
  if(limits[k]){
   a[k]=a[k].trim();
   requireThat(a[k].length<=limits[k]&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(a[k]),'Shorten the text on your custom page.');
  }
 }
}
