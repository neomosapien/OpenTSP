// A project in the address: JSON, deflated, base64url. It stays in the fragment, which browsers do not send to the server.
const LIMIT = 32 << 20;

async function through(bytes, stream) {
  const reader = new Blob([bytes]).stream().pipeThrough(stream).getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > LIMIT) {
      await reader.cancel();
      throw new Error('the shared project is too large');
    }
    parts.push(value);
  }
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}

export async function pack(project) {
  const text = new TextEncoder().encode(JSON.stringify(project));
  const bytes = await through(text, new CompressionStream('deflate-raw'));
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export async function unpack(text) {
  const s = atob(text.replaceAll('-', '+').replaceAll('_', '/'));
  const bytes = Uint8Array.from(s, c => c.charCodeAt(0));
  const p = JSON.parse(new TextDecoder().decode(await through(bytes, new DecompressionStream('deflate-raw'))));
  const str = v => (typeof v === 'string' ? v : '');
  return { source: str(p.source), data: str(p.data), config: typeof p.config === 'string' ? p.config : null };
}
