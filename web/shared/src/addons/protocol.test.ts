import {describe,it,expect} from 'vitest';
import {endpoint,publicHttps,matches,matchesFallback,fallbackTitle,mainArtist,flacInfo,encodeAddonItemId,parseAddonItemId,isAddonItemId,isLosslessUpgradeManifest,manifestOf} from './protocol';
describe('addon contract',()=>{
 it('preserves private paths and query parameters without breaking opaque ids',()=>{expect(endpoint('https://example.com/private/manifest.json?token=test','stream/a%2Fb',{quality:'lossless'})).toBe('https://example.com/private/stream/a%2Fb?token=test&quality=lossless');});
 it('rejects local destinations and credentials',()=>{for(const url of ['http://example.com','https://127.0.0.1','https://10.0.0.1','https://user:password@example.com'])expect(()=>publicHttps(url)).toThrow();});
 it('requires matching title, performer and duration',()=>{const wanted={title:'Example',artist:'An Artist',duration:200};expect(matches(wanted,{...wanted,id:'1'})).toBe(true);expect(matches(wanted,{...wanted,id:'2',title:'Example Live'})).toBe(false);expect(matches(wanted,{...wanted,id:'3',duration:250})).toBe(false);});
 it('matches complete credited performers including bullet/semicolon separators and rejects missing artists',()=>{const wanted={title:'Example',artist:'One & Two',duration:200};expect(matches(wanted,{...wanted,id:'1',artist:'One, Two, Three'})).toBe(true);expect(matches(wanted,{...wanted,id:'2',artist:'One'})).toBe(false);expect(matches({...wanted,artist:''},{...wanted,id:'3'})).toBe(false);expect(matches({title:'Example',artist:'One • Two',duration:200},{id:'4',title:'Example',artist:'One; Two',duration:200})).toBe(true);});
 it('supports Android-parity fallback title/artist cleaning and rejects karaoke/instrumental mismatches',()=>{
  const fbTitle = fallbackTitle('Sommartider (med Gäst)');
  expect(fbTitle).toBe('Sommartider');
  expect(mainArtist('Gyllene Tider • Gäst')).toBe('Gyllene Tider');
  const fallbackRec = {title: fbTitle!, artist: mainArtist('Gyllene Tider • Gäst'), duration: 201};
  expect(matchesFallback(fallbackRec, {id:'1', title:'Sommartider - 2004 Remaster', artist:'Gyllene Tider', duration:200})).toBe(true);
  expect(matchesFallback(fallbackRec, {id:'2', title:'Sommartider', artist:'Gyllene Tider', album:'Karaoke Hits', duration:200})).toBe(false);
 });
 it('does not trust a filename or provider label for FLAC',()=>{expect(()=>flacInfo(new TextEncoder().encode('<html>error</html>'))).toThrow();});
 it('supports Protocol v2 item IDs and manifest upgradeability rules',()=>{
  const id = encodeAddonItemId('soundcloud', '123456');
  expect(id).toBe('addon:soundcloud:123456');
  expect(isAddonItemId(id)).toBe(true);
  expect(parseAddonItemId(id)).toEqual({addonId:'soundcloud', nativeId:'123456'});
  expect(parseAddonItemId('dQw4w9WgXcQ')).toBeNull();
  const sc = manifestOf({protocolVersion:2, id:'soundcloud', name:'SoundCloud', capabilities:['audio_source','metadata','related'], upgradeable:false, login:false});
  expect(isLosslessUpgradeManifest(sc)).toBe(false);
  const v1 = manifestOf({id:'lossless', name:'Lossless'});
  expect(isLosslessUpgradeManifest(v1)).toBe(true);
 });
});
