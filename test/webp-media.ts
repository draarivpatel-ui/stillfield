// Small WebP files and containers for the refusal tests. The two base64 files were written by real encoders.
export const STILL_WEBP = Buffer.from('UklGRjgAAABXRUJQVlA4ICwAAACQAwCdASpAAEAAPpFIpE0lpCOiIggAsBIJaQAAE+hC4wC6mniAAORAAAAAAA==', 'base64');
export const STILL_WEBP_ODD_PADDING = Buffer.from('UklGRjIAAABXRUJQVlA4TCUAAAAvAUAAAB8wHwKBJIX9IVcQCCQL5A+6wPwHFeGBbIAyVdhE9D92AA==', 'base64');
export const ANIMATED_WEBP = Buffer.from(
  'UklGRsYAAABXRUJQVlA4WAoAAAACAAAAPwAAPwAAQU5JTQYAAAD/////AgBBTk1GLgAAAAAAAAAAAD8AAD8AAIIAAAJWUDhMFQAAAC8/wA8ABxD9j/4HgITw/70W0f/UDwBBTk1GLgAAAAAAAAAAAD8AAD8AAIIAAABWUDhMFQAAAC8/wA8AB9D/iP4HgITw/70W0f/UDwBBTk1GLgAAAAAAAAAAAD8AAD8AAIIAAABWUDhMFQAAAC8/wA8ABxDR//4HgITw/70W0f/UDwA=',
  'base64',
);

function chunk(type: string, payload: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.write(type, 0, 'latin1');
  head.writeUInt32LE(payload.length, 4);
  return Buffer.concat([head, payload, payload.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0)]);
}

export function webpContainer(chunks: Buffer[]): Buffer {
  const body = Buffer.concat(chunks);
  const head = Buffer.alloc(12);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(4 + body.length, 4);
  head.write('WEBP', 8, 'latin1');
  return Buffer.concat([head, body]);
}

export function vp8x(animation: boolean): Buffer {
  const payload = Buffer.alloc(10);
  payload[0] = animation ? 0x02 : 0;
  payload[4] = 63;
  payload[7] = 63;
  return chunk('VP8X', payload);
}

export function animChunk(): Buffer {
  return chunk('ANIM', Buffer.from([0xff, 0xff, 0xff, 0xff, 0, 0]));
}

export const WEBP_FLAG_WITHOUT_ANIM = webpContainer([vp8x(true)]);
export const WEBP_ANIM_WITHOUT_FLAG = webpContainer([vp8x(false), animChunk()]);
export const WEBP_ANIM_WITHOUT_VP8X = webpContainer([animChunk()]);
export const WEBP_CUT = ANIMATED_WEBP.subarray(0, 100);
