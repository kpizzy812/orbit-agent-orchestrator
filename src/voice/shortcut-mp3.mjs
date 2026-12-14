import { execFile } from 'node:child_process';

// MPEG-1 Layer III, mono, 64 kbps at 48 kHz: 192 bytes per frame.
// Zero side information means no spectral data. Two frames allow auto-detection.
const frame = Buffer.alloc(192);
frame.writeUInt32BE(0xfffb54c0);
export function silenceMp3() {
  return Buffer.concat([frame,frame]);
}

// Check the first Layer III header, skipping an optional syncsafe-sized ID3v2 tag.
export function hasMp3Header(audio) {
  let i=0;
  if (audio.toString('latin1',0,3)==='ID3') {
    if (audio.length<10) return false;
    for (const byte of audio.subarray(6,10)) {
      if (byte>127) return false;
      i=i*128+byte;
    }
    i+=10;
  }
  return audio.length>=i+4 && audio[i]===0xff && (audio[i+1]&0xe6)===0xe2 &&
    (audio[i+1]&0x18)!==8 && (audio[i+2]&0x0c)!==0x0c && (audio[i+2]>>4)!==15;
}

export async function shortcutMp3(wav) {
  if (wav.toString('latin1',0,4)!=='RIFF') return wav;
  return new Promise(resolve=>{
    const child=execFile('ffmpeg',[
      '-nostdin','-v','error','-f','wav','-i','pipe:0','-map_metadata','-1',
      '-ac','1','-c:a','libmp3lame','-b:a','128k','-f','mp3','pipe:1',
    ],{env:{PATH:process.env.PATH},encoding:'buffer',timeout:5000,maxBuffer:2*1024*1024},
    (err,out)=>resolve(!err && hasMp3Header(out) ? out : wav));
    child.stdin.on('error',()=>resolve(wav));
    child.stdin.end(wav);
  });
}
