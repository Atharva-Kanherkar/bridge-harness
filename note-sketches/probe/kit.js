import rough from 'roughjs';
(()=>{const g=(rough.default||rough).generator();let seed=7,S,R,T;const W=592;
const esc=s=>String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;');
const P=(d,c='ln',dash)=>g.toPaths(d).map(p=>`<path d="${p.d.replace(/(\.\d)\d+/g,'$1')}" class="${c}"${dash?' stroke-dasharray="7 6"':''}/>`).join('');
const o=(r=1.15)=>({seed:++seed,roughness:r,bowing:1.1,stroke:'x'});
const path=(d,c,r=.6,dash)=>P(g.path(d,o(r)),c,dash);
const rr=(x,y,w,h,r)=>`M${x+r} ${y}H${x+w-r}Q${x+w} ${y} ${x+w} ${y+r}V${y+h-r}Q${x+w} ${y+h} ${x+w-r} ${y+h}H${x+r}Q${x} ${y+h} ${x} ${y+h-r}V${y+r}Q${x} ${y} ${x+r} ${y}Z`;
const bx=(x,y,w,h,f,r)=>`<path d="${rr(x,y,w,h,r)}" class="f-${f}"/>`+path(rr(x,y,w,h,r),'ln',.7);
const ci=(x,y,d)=>`<circle cx="${x}" cy="${y}" r="${d/2}" class="f-tint"/>`+P(g.circle(x,y,d,o(.8)));
const I={person:(x,y)=>ci(x+17,y+9,16)+path(`M${x+4} ${y+34}Q${x+5} ${y+20} ${x+17} ${y+20}Q${x+29} ${y+20} ${x+30} ${y+34}`),
laptop:(x,y)=>bx(x+4,y+4,28,19,'tint',3)+path(`M${x} ${y+30}H${x+36}L${x+32} ${y+24}H${x+4}Z`),
phone:(x,y)=>bx(x+9,y,18,33,'tint',4)+path(`M${x+15} ${y+28}H${x+21}`),
server:(x,y)=>[0,12,24].map(i=>bx(x+2,y+i,32,10,'tint',2)+`<circle cx="${x+8}" cy="${y+i+5}" r="1.6" class="dot"/>`).join(''),
database:(x,y)=>`<path d="M${x+4} ${y+6}V${y+28}Q${x+18} ${y+38} ${x+32} ${y+28}V${y+6}Z" class="f-tint"/>`+path(`M${x+4} ${y+6}Q${x+18} ${y-4} ${x+32} ${y+6}Q${x+18} ${y+16} ${x+4} ${y+6}V${y+28}Q${x+18} ${y+38} ${x+32} ${y+28}V${y+6}M${x+4} ${y+17}Q${x+18} ${y+27} ${x+32} ${y+17}`),
lock:(x,y)=>path(`M${x+9} ${y+15}V${y+9}Q${x+18} ${y-5} ${x+27} ${y+9}V${y+15}`)+bx(x+4,y+14,28,20,'tint',3)+`<circle cx="${x+18}" cy="${y+24}" r="2.4" class="dot"/>`,
key:(x,y)=>ci(x+8,y+16,14)+path(`M${x+15} ${y+16}H${x+35}V${y+23}M${x+28} ${y+16}V${y+22}`),
cloud:(x,y)=>path(`M${x+8} ${y+28}Q${x-3} ${y+27} ${x+2} ${y+18}Q${x+4} ${y+12} ${x+10} ${y+13}Q${x+15} ${y} ${x+25} ${y+8}Q${x+30} ${y+11} ${x+30} ${y+15}Q${x+39} ${y+17} ${x+35} ${y+25}Q${x+33} ${y+28} ${x+29} ${y+28}Z`),
mail:(x,y)=>bx(x,y+6,36,24,'tint',3)+path(`M${x+1} ${y+8}L${x+18} ${y+20}L${x+35} ${y+8}`),
file:(x,y)=>path(`M${x+6} ${y}H${x+23}L${x+31} ${y+8}V${y+34}H${x+6}ZM${x+23} ${y}V${y+8}H${x+31}M${x+11} ${y+16}H${x+26}M${x+11} ${y+23}H${x+22}`),
clock:(x,y)=>ci(x+18,y+17,32)+path(`M${x+18} ${y+8}V${y+17}L${x+25} ${y+21}`),
globe:(x,y)=>ci(x+18,y+17,32)+path(`M${x+2} ${y+17}H${x+34}M${x+18} ${y+1}Q${x+4} ${y+17} ${x+18} ${y+33}Q${x+32} ${y+17} ${x+18} ${y+1}`),
code:(x,y)=>path(`M${x+11} ${y+6}L${x+1} ${y+16}L${x+11} ${y+26}M${x+25} ${y+6}L${x+35} ${y+16}L${x+25} ${y+26}M${x+21} ${y+3}L${x+15} ${y+29}`),
message:(x,y)=>path(`M${x} ${y+2}H${x+36}V${y+24}H${x+15}L${x+8} ${y+32}V${y+24}H${x}ZM${x+7} ${y+10}H${x+29}M${x+7} ${y+17}H${x+22}`)};
const LH={h:22,b:19,s:17,n:19};
const txt=(x,y,s,k,a='middle',c='')=>{const L=String(s).split('\n');T.push({x,y,k,a,s,n:L.length});return L.map((l,i)=>`<text x="${x}" y="${y+i*LH[k]}" text-anchor="${a}" class="t-${k} ${c}">${esc(l)}</text>`).join('')};
const api={box(x,y,w,h,{title,text,icon,tone='card',dashed,top}={}){const a={x,y,w,h,name:title||text||'box'};R.push(a);
 S+=`<path d="${rr(x,y,w,h,13)}" class="f-${tone}"/>`+path(rr(x,y,w,h,13),'ln',.9,dashed);
 const tl=title?title.split('\n').length:0,bl=text?text.split('\n').length:0,hh=(icon?42:0)+tl*22+bl*17;let cy=y+(top?14:Math.max(8,(h-hh)/2));
 if(hh>h-10&&!top)console.error(`sketch: "${a.name}" needs a box ${Math.ceil(hh+16)} tall, it is ${h}`);
 if(icon){if(!I[icon])console.error(`sketch: no icon "${icon}"; there is ${Object.keys(I).join(', ')}`);else S+=I[icon](x+w/2-18,cy);cy+=42}
 if(title){S+=`<g data-in="${R.length-1}">`+txt(x+w/2,cy+16,title,'h')+'</g>';cy+=tl*22}
 if(text)S+=`<g data-in="${R.length-1}">`+txt(x+w/2,cy+13,text,'s')+'</g>';return a},
 arrow(a,b,{label,tone,dashed,both}={}){const c=tone==='accent'?'ac':'ln',G=5;let x1,y1,x2,y2;
 const oy=[Math.max(a.y,b.y),Math.min(a.y+a.h,b.y+b.h)],ox=[Math.max(a.x,b.x),Math.min(a.x+a.w,b.x+b.w)];
 if(oy[1]-oy[0]>12){y1=y2=(oy[0]+oy[1])/2;[x1,x2]=a.x<b.x?[a.x+a.w+G,b.x-G]:[a.x-G,b.x+b.w+G]}
 else if(ox[1]-ox[0]>12){x1=x2=(ox[0]+ox[1])/2;[y1,y2]=a.y<b.y?[a.y+a.h+G,b.y-G]:[a.y-G,b.y+b.h+G]}
 else if(Math.abs(a.x-b.x)>Math.abs(a.y-b.y)||1){[x1,x2]=a.x<b.x?[a.x+a.w+G,b.x-G]:[a.x-G,b.x+b.w+G];y1=a.y+a.h/2;y2=b.y+b.h/2;if(Math.abs(x2-x1)<24){[y1,y2]=a.y<b.y?[a.y+a.h+G,b.y-G]:[a.y-G,b.y+b.h+G];x1=a.x+a.w/2;x2=b.x+b.w/2}}
 const L=Math.hypot(x2-x1,y2-y1)||1;if(L<16)console.error(`sketch: the arrow from "${a.name}" to "${b.name}" has no room; leave 32 between boxes`);
 const bend=x1===x2||y1===y2?0:8,cx=(x1+x2)/2-(y2-y1)/L*bend,cy=(y1+y2)/2+(x2-x1)/L*bend;
 const head=(x,y,fx,fy)=>{const A=Math.atan2(y-fy,x-fx),h=t=>`${(x-11*Math.cos(A+t)).toFixed(1)} ${(y-11*Math.sin(A+t)).toFixed(1)}`;return path(`M${h(.5)}L${x} ${y}L${h(-.5)}`,c,.4)};
 S+=path(`M${x1} ${y1}Q${cx} ${cy} ${x2} ${y2}`,c,1,dashed)+head(x2,y2,cx,cy)+(both?head(x1,y1,cx,cy):'');
 if(label)S+=x1===x2?txt(x1+9,(y1+y2)/2+5,label,'n','start',tone==='accent'?'acc':'mut'):txt((x1+x2)/2,Math.min(y1,y2)+(y1===y2?-9:(Math.abs(y2-y1)/2-10)),label,'n','middle',tone==='accent'?'acc':'mut')},
 note(x,y,s,{tone,align='start'}={}){S+=txt(x,y,s,'n',align,tone==='accent'?'acc':'mut')},heading(x,y,s){S+=txt(x,y,s,'h','start')},icon(n,x,y){S+=(I[n]||(()=>''))(x,y)},
 tick(x,y){S+=path(`M${x-7} ${y}L${x-2} ${y+6}L${x+8} ${y-7}`,'ok',.4)},cross(x,y){S+=path(`M${x-7} ${y-7}L${x+7} ${y+7}M${x+7} ${y-7}L${x-7} ${y+7}`,'ac',.4)}};
const css=`.paper{font-family:var(--font-sans,system-ui);--ink:var(--foreground,#1c1b17);--mut:var(--muted-foreground,#6b6a62);--pap:color-mix(in srgb,var(--card,#fff) 93%,#b9a24f);--crd:color-mix(in srgb,var(--card,#fff) 98%,#b9a24f);--tnt:color-mix(in srgb,var(--pap) 84%,var(--ink));--acc:#c9603c;--okc:#6f8f52;background:var(--pap);border-radius:18px;padding:26px 24px 20px;color:var(--ink)}
.paper h2{font:600 25px/1.2 Newsreader,Georgia,serif;letter-spacing:-.01em;margin:0 0 4px}.paper p{margin:0 0 16px;color:var(--mut);font-size:14px;line-height:1.5}
.paper svg{display:block;width:100%;height:auto;overflow:visible}.ln,.ac,.ok{fill:none;stroke:var(--ink);stroke-width:1.35;stroke-linecap:round;stroke-linejoin:round}.ac{stroke:var(--acc);stroke-width:1.9}.ok{stroke:var(--okc);stroke-width:2}
.f-card{fill:var(--crd)}.f-tint{fill:var(--tnt)}.f-accent{fill:color-mix(in srgb,var(--acc) 16%,var(--crd))}.dot{fill:var(--ink)}
.paper text{fill:var(--ink)}.t-h{font:600 18px Newsreader,Georgia,serif}.t-s{font-size:12.5px;fill:var(--mut)!important}.t-n{font:500 italic 15px Newsreader,Georgia,serif;paint-order:stroke;stroke:var(--pap);stroke-width:5px;stroke-linejoin:round}.paper .acc{fill:var(--acc)}.paper .mut{fill:var(--mut)}`;
window.sketch=(title,sub,height,draw)=>{S='';R=[];T=[];if(!document.getElementById('sk')){const st=Object.assign(document.createElement('style'),{id:'sk',textContent:css});document.head.append(st)}
 draw(api);const el=document.createElement('div');el.className='paper';el.innerHTML=`<h2>${esc(title)}</h2><p>${esc(sub)}</p><svg viewBox="0 0 ${W} ${height}" role="img" aria-label="${esc(title+'. '+sub).replace(/"/g,'&quot;')}">${S}</svg>`;(document.body??document.documentElement).append(el);
 const inside=(a,b)=>a.x>=b.x&&a.y>=b.y&&a.x+a.w<=b.x+b.w&&a.y+a.h<=b.y+b.h,hit=(a,b)=>a.x<b.x+b.w&&b.x<a.x+a.w&&a.y<b.y+b.h&&b.y<a.y+a.h;
 R.forEach((a,i)=>{if(a.x<0||a.y<0||a.x+a.w>W||a.y+a.h>height)console.error(`sketch: "${a.name}" is outside the picture (592 x ${height})`);R.slice(i+1).forEach(b=>{if(hit(a,b)&&!inside(a,b)&&!inside(b,a))console.error(`sketch: "${a.name}" and "${b.name}" overlap`)})});
 (document.fonts?document.fonts.ready:Promise.resolve()).then(()=>{const B=[...el.querySelectorAll('text')].map(t=>({t,b:t.getBBox(),i:t.parentNode.dataset?.in}));
 B.forEach(({t,b,i})=>{const r=i===undefined?{x:0,y:0,w:W,h:height}:R[i];const out=Math.max(r.x-b.x,b.x+b.width-r.x-r.w);if(out>1)console.error(`sketch: "${t.textContent}" sticks out of its ${i===undefined?'picture':'box'} by ${Math.ceil(out)}; break the line or widen it`);
 if(i===undefined)R.forEach(r=>{if(hit({x:b.x,y:b.y+4,w:b.width,h:b.height-8},r)&&!inside({x:b.x,y:b.y,w:b.width,h:b.height},r))console.error(`sketch: the text "${t.textContent}" runs into "${r.name}"`)})})})};
})();
