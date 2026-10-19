import test from 'node:test';
import assert from 'node:assert/strict';
import {pageFunctions} from './helpers.mjs';

test('an older avatar image callback cannot repaint a newer photo',()=>{
  const nodes=new Map(),images=[];
  const document={getElementById(id){if(!nodes.has(id))nodes.set(id,{textContent:'',style:{},classList:{add(){},remove(){}}});return nodes.get(id);},querySelectorAll:()=>[]};
  class Image {constructor(){images.push(this);}}
  const {context:c}=pageFunctions('index.html',{document,Image,currentUser:'Synthetic Staff',guideServerPhotoUrl:'/photo-old',guideConfirmedPhotoPreview:null,guidePhotoRenderSequence:0,GUIDE_PROFILE_PHOTO_KEY:'test',localStorage:{getItem:()=>null},guidePhotoByName:new Map()});
  c.applyProfilePhoto();
  c.guideServerPhotoUrl='/photo-new';c.applyProfilePhoto();
  for(const image of images.filter(image=>image.src==='/photo-new'))image.onload();
  for(const image of images.filter(image=>image.src==='/photo-old'))image.onload();
  for(const id of ['sidebarAvatar','homeProfileAvatar','profilePhotoPreview'])assert.equal(nodes.get(id).style.backgroundImage,'url(/photo-new)');
});

test('crop geometry fills the square and bounds pan at every zoom',()=>{
  const c=pageFunctions('index.html',{}).context;
  for(const [width,height] of [[600,300],[300,600],[400,400]])for(const zoom of [1,1.5,3])for(const x of [-10000,0,10000]){
    const box=c.profilePhotoTransform(width,height,zoom,x,-x);
    assert(box.x<=0&&box.y<=0);assert(box.x+box.width>=512);assert(box.y+box.height>=512);
  }
});

test('an identity read started before a confirmed photo change cannot restore the previous photo',async()=>{
  let resolve,painted=0;
  const c=pageFunctions('index.html',{guidePhotoChangeSequence:0,guideServerPhotoUrl:'/current',fetch:()=>new Promise(done=>{resolve=done;})}).context;
  c.applyProfilePhoto=()=>painted++;
  const pending=c.syncGuideServerPhoto();c.guidePhotoChangeSequence++;c.guideServerPhotoUrl='/new';
  resolve({ok:true,json:async()=>({photoUrl:'/old'})});await pending;
  assert.equal(c.guideServerPhotoUrl,'/new');assert.equal(painted,0);
});

test('out-of-order selection loads and cancelled loads cannot replace the active crop',()=>{
  const images=[],drawn=[],revoked=[],nodes=new Map();
  class Image{constructor(){images.push(this);this.naturalWidth=600;this.naturalHeight=300;}}
  const ctx={clearRect(){},fillRect(){},drawImage(image){drawn.push(image);}};
  const document={activeElement:{focus(){}},querySelectorAll:()=>[],getElementById(id){
    if(!nodes.has(id))nodes.set(id,{width:512,height:512,open:false,textContent:'',disabled:false,value:'',getContext:()=>ctx,setAttribute(){},focus(){},showModal(){this.open=true;},close(){this.open=false;}});
    return nodes.get(id);
  }};
  let url=0;
  const c=pageFunctions('index.html',{document,Image,URL:{createObjectURL:()=>String(++url),revokeObjectURL:value=>revoked.push(value)},photoCropState:null,photoCropLoadSequence:0,t:key=>key,toast(){}}).context;
  c.saveProfilePhoto({size:100,name:'first.png'});c.saveProfilePhoto({size:100,name:'second.png'});
  images[0].onload();assert.equal(c.photoCropState.image,null);
  images[1].onload();assert.equal(c.photoCropState.image,images[1]);assert.deepEqual(drawn,[images[1]]);
  c.cancelProfilePhotoCrop();images[0].onload();images[1].onload();
  assert.equal(c.photoCropState,null);assert.equal(nodes.get('photoCropDialog').open,false);assert.equal(drawn.length,1);assert.deepEqual(revoked,['1','2']);
});
