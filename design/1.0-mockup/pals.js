// 登录页左边站在云里的四只折纸鸟：身子是图，眼睛是画上去的，跟着鼠标转；输密码时扭头闭眼，偶尔有一只忍不住看一眼
// x 是身子正中，b 是脚底，w、h 是大小，ey 是眼睛高度，gp 是两只眼睛离正中多远，lk 是眼珠子
const PAL=[
 {k:'blue',x:352,b:862,w:161.5,h:520,ey:.212,gp:29,r:14,lk:1,sk:6},
 {k:'gold',x:676,b:856,w:239.5,h:290,ey:.345,gp:37,r:9.5,lk:0,sk:5},
 {k:'navy',x:508,b:864,w:244.5,h:370,ey:.292,gp:37,r:10.5,lk:0,sk:5},
 {k:'coral',x:190,b:868,w:262,h:250,ey:.395,gp:42,r:14.5,lk:1,sk:4}]
const peye=(p,x)=>`<g data-e transform="translate(${x} 0)"><g data-o>${p.lk?`<circle r="${p.r}" fill="#fff"/><circle r="${(p.r*.52).toFixed(1)}" fill="#0f1e3a" data-u/>`:`<g data-u><circle r="${p.r}" fill="#15213a"/><circle cx="${(p.r*.32).toFixed(1)}" cy="${(-p.r*.34).toFixed(1)}" r="${(p.r*.3).toFixed(1)}" fill="#fff"/></g>`}</g><path data-c d="M${-p.r} -1q${p.r} ${(p.r*.85).toFixed(1)} ${2*p.r} 0" fill="none" stroke="${p.k=='gold'||p.k=='navy'?'#15213a':'#0f1e3acc'}" stroke-width="3.4" stroke-linecap="round" opacity="0"/></g>`
const pals=()=>`<svg class="a" id="pals" aria-hidden="true" style="left:0;top:0" width="832" height="900" viewBox="0 0 832 900">${PAL.map(p=>`<g data-p="${p.k}"><image href="img/lp_${p.k}.webp" x="${p.x-p.w/2}" y="${p.b-p.h}" width="${p.w}" height="${p.h}"/><g data-f>${peye(p,-p.gp)}${peye(p,p.gp)}</g></g>`).join('')}</svg>`
const PV={x:1100,y:430,mode:'free',t0:0,on:0,s:PAL.map(()=>({x:0,y:0,k:0,h:0})),bl:PAL.map((_,i)=>1200+i*900)}
const lerp=(a,b,t)=>a+(b-a)*t,pey=p=>p.b-p.h+p.h*p.ey
// 现在该往哪看：没碰输入框时看鼠标，填邮箱时凑过去看，输密码时全都扭开
function palAim(p,i,t){const fe=document.activeElement,inp=/^(INPUT|TEXTAREA)$/.test(fe?.tagName)&&fe.closest('.sif'),pw=inp&&/^(pwd|npw)$/.test(fe.id),see=pw&&fe.type=='text',m=PV.mode
 if(m=='good')return {x:.9,y:-.3,k:.2,shut:0}
 if(pw){if(see)return {x:-1,y:-.75,k:-.9,shut:i==1||i==2}
  const pk=i==1&&(t%4200)>3100;return pk?{x:1,y:.05,k:1,shut:0,h:18}:{x:-1,y:-.45+.12*i,k:-.6,shut:i!=0}}
 let tx=PV.x,ty=PV.y;if(inp){const c=PV.fr;tx=c.x+(fe.id=='c6'?Math.min(5,S.c6.length)*62+28:26+Math.min(300,fe.value.length*9));ty=c.y}
 const dx=tx-p.x-6,dy=ty-pey(p),d=Math.hypot(dx,dy)||1,n=Math.min(1,d/260);return {x:dx/d*n,y:dy/d*n,k:dx/d*n*(inp?1:.75),shut:0,h:inp&&i<2?14:0}}
function palTick(t){const v=$('#pals');if(!v||S.page!='login'){PV.on=0;return}
 const fe=document.activeElement;if(fe?.closest?.('.sif')){const o=stage.getBoundingClientRect(),z=o.width/1440,q=fe.getBoundingClientRect();PV.fr={x:(q.left-o.left)/z,y:(q.top+q.height/2-o.top)/z}}
 const el=(t-PV.t0)/1000;if(PV.mode!='free'&&el>1.1)PV.mode='free'
 PAL.forEach((p,i)=>{const g=v.children[i],s=PV.s[i],a=palAim(p,i,t),q=calm.matches?1:.13;for(const k of 'xyk')s[k]=lerp(s[k],a[k],q);s.h=lerp(s.h,a.h||0,q)
  const sc=calm.matches?1:1+s.h/p.h,sk=calm.matches?0:-s.k*p.sk,sh=PV.mode=='bad'&&!calm.matches?Math.sin(el*34)*9*Math.max(0,1-el/.6):0,jp=PV.mode=='good'&&!calm.matches?-Math.abs(Math.sin((el*1.5-i*.09)*Math.PI))*46*(el<.75?1:0):0,br=calm.matches?0:Math.sin(t/1500+i*1.7)*.004
  g.setAttribute('transform',`translate(${(p.x+sh).toFixed(2)} ${(p.b+jp).toFixed(2)}) skewX(${sk.toFixed(3)}) scale(1 ${(sc+br).toFixed(4)}) translate(${-p.x} ${-p.b})`)
  g.children[1].setAttribute('transform',`translate(${p.x+s.x*3} ${pey(p)+s.y*2})`)
  if(t>PV.bl[i]+130)PV.bl[i]=t+2200+((i*977+t)%2600);const shut=a.shut||t>PV.bl[i]&&!calm.matches,m=p.lk?p.r*.44:p.r*.62
  for(const e of g.querySelectorAll('[data-e]')){e.querySelector('[data-u]').setAttribute('transform',`translate(${(s.x*m).toFixed(2)} ${(s.y*m).toFixed(2)})`);e.querySelector('[data-o]').setAttribute('opacity',shut?0:1);e.querySelector('[data-c]').setAttribute('opacity',shut?1:0)}})
 requestAnimationFrame(palTick)}
function palsOn(){if(!PV.on){PV.on=1;requestAnimationFrame(palTick)}}
function palMood(m){PV.mode=m;PV.t0=performance.now()}
