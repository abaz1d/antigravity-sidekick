let generation = 0;
let srcDirUrl = '';
let runtimeUrl = '';
let loaderUrl = '';

export function initialize(data) {
  srcDirUrl = data?.srcDirUrl || '';
  runtimeUrl = data?.runtimeUrl || '';
  loaderUrl = data?.loaderUrl || '';
  if (data?.port) {
    data.port.on('message', (msg) => {
      if (typeof msg?.generation === 'number') {
        generation = msg.generation;
      }
    });
  }
}

export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  if (
    generation > 0 &&
    resolved?.url &&
    resolved.url.startsWith('file://') &&
    resolved.url.startsWith(srcDirUrl) &&
    resolved.url !== runtimeUrl &&
    resolved.url !== loaderUrl &&
    !resolved.url.includes('?skgen=') &&
    !resolved.url.includes('&skgen=')
  ) {
    const sep = resolved.url.includes('?') ? '&' : '?';
    return { ...resolved, url: `${resolved.url}${sep}skgen=${generation}` };
  }
  return resolved;
}
