// Synthetic PNG, VP8 WebM and PCM wave, retained from the earlier acceptance suite.
export const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4f4ABAASBAcB32QMdAAAAAElFTkSuQmCC';
// Two locally synthesized media fixtures (32×32 VP8 and a 3-second 48 kHz PCM silence).
export const video =
  'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAIWEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggEjTbuMU6uEHFO7a1OsggIA7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjEuNy4xMDNXQYxMYXZmNjEuNy4xMDNEiYhAj0AAAAAAABZUrmvIrgEAAAAAAAA/14EBc8WIkp0TBKJO/ricgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QdzWUA4JCwgSC6gSCagQJVsIRVuYEBElTDZ/tzc59jwIBnyJlFo4dFTkNPREVSRIeMTGF2ZjYxLjcuMTAzc3PWY8CLY8WIkp0TBKJO/rhnyKFFo4dFTkNPREVSRIeUTGF2YzYxLjE5LjEwMSBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAxLjAwMDAwMDAwMAAfQ7Z12OeBAKO8gQAAgNACAJ0BKiAAIAAARwiFhYiFhIgCAgJ1qgP4AgghKZ5w/vtol/89M15g/yc//bkf7cj/bkf/tsIAo5WBAfQAsQEAARAQABgAGFgv9AAIcAAcU7trkbuPs4EAt4r3gQHxggGj8IED';
export function wave() {
  const n = 48000 * 3 * 2,
    b = new Uint8Array(n + 44),
    d = new DataView(b.buffer);
  const t = (i, s) => [...s].forEach((c, j) => (b[i + j] = c.charCodeAt(0)));
  t(0, 'RIFF');
  d.setUint32(4, n + 36, true);
  t(8, 'WAVE');
  t(12, 'fmt ');
  d.setUint32(16, 16, true);
  d.setUint16(20, 1, true);
  d.setUint16(22, 1, true);
  d.setUint32(24, 48000, true);
  d.setUint32(28, 96000, true);
  d.setUint16(32, 2, true);
  d.setUint16(34, 16, true);
  t(36, 'data');
  d.setUint32(40, n, true);
  return b;
}
export function largePNG() {
  const original = Uint8Array.from(atob(image), (c) => c.charCodeAt(0)),
    data = new Uint8Array(418000).fill(65);
  data.set([67, 111, 109, 109, 101, 110, 116, 0]);
  const out = new Uint8Array(original.length + 12 + data.length),
    off = original.length - 12,
    end = off + 8 + data.length;
  out.set(original.subarray(0, off));
  const v = new DataView(out.buffer);
  v.setUint32(off, data.length);
  out.set([116, 69, 88, 116], off + 4);
  out.set(data, off + 8);
  let c = 0xffffffff;
  for (let k = off + 4; k < end; k++) {
    c ^= out[k];
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  v.setUint32(end, (c ^ 0xffffffff) >>> 0);
  out.set(original.subarray(off), end + 4);
  return out;
}
