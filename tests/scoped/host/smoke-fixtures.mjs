import { deflateSync, crc32 } from 'node:zlib';
export const smokeInfo = {
  EmptyImage: {
    input: {
      required: {
        width: ['INT', { min: 1, max: 8192 }],
        height: ['INT', { min: 1, max: 8192 }],
        batch_size: ['INT', { min: 1, max: 64 }],
        color: ['INT', { min: 0, max: 16777215 }],
      },
    },
    output: ['IMAGE'],
    python_module: 'nodes',
  },
  SaveImage: {
    input: { required: { images: ['IMAGE'], filename_prefix: ['STRING'] } },
    output: [],
    output_node: true,
    python_module: 'nodes',
  },
};
export function smokePNG(width, height) {
  const chunk = (t, d) => {
    const b = Buffer.alloc(d.length + 12);
    b.writeUInt32BE(d.length);
    b.write(t, 4, 4, 'ascii');
    d.copy(b, 8);
    b.writeUInt32BE(crc32(b.subarray(4, b.length - 4)), b.length - 4);
    return b;
  };
  const hdr = Buffer.alloc(13);
  hdr.writeUInt32BE(width);
  hdr.writeUInt32BE(height, 4);
  hdr[8] = 8;
  hdr[9] = 2;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', hdr),
    chunk('IDAT', deflateSync(Buffer.alloc(height * (1 + 3 * width)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
