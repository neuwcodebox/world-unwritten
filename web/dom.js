export const el=id=>document.getElementById(id);
export function text(tag,value,cls){const x=document.createElement(tag);x.textContent=value;if(cls)x.className=cls;return x;}
export function option(value,label){const node=text('option',label);node.value=value;return node;}
export function clear(node){node.replaceChildren();}
