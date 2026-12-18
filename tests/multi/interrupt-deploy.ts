// Loaded only by the disposable deployment test. Interrupt the CLI after
// the node accepts a specific transaction, before the wallet sees its receipt.
if (process.argv[1]?.endsWith('/src/deploy.ts')) {
  const { has, read, save } = await import('../../src/state.ts');
  const [role, step] = process.env.EEZ_INTERRUPT!.split('/');
  if (read('network').peer === (role === 'peer')) {
    const original = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const response = await original(url, init);
      if (typeof init?.body === 'string') {
        const body = JSON.parse(init.body);
        const calls = Array.isArray(body) ? body : [body];
        if (step === 'base' && calls.some(call => call.method === 'aztec_sendTx') && has('submitted-setup-base') && response.ok) {
          const hash = read('submitted-setup-base').aztecTx;
          save('interrupted-base', { hash });
          console.log('Interrupted Aztec deployment', role, step, hash);
          process.exit(76);
        }
        if (body.method === 'eth_sendRawTransaction' && body.params[0] === read('deployment-progress').signed[step]) {
          const { result: hash } = await response.clone().json() as { result?: string };
          if (hash) {
            save('interrupted-' + step, { hash });
            console.log('Interrupted deployment', role, step, hash);
            process.exit(76);
          }
        }
      }
      return response;
    };
  }
}
export {};
