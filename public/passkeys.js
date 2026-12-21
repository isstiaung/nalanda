// Passkeys (ARCH.md §16 #131): "Sign in with a passkey" on the login page and "Add a passkey" on Account. Each asks the
// server for a challenge, hands it to the browser, and posts the answer with the form it stands in.
(() => {
  const supported = 'PublicKeyCredential' in window && 'credentials' in navigator;
  const bytes = (text) => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (ch) => ch.charCodeAt(0));
  const text = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

  const signIn = async ({ challenge }) => {
    const { id, response } = await navigator.credentials.get({ publicKey: { challenge: bytes(challenge), userVerification: 'required' } });
    return { id, client: text(response.clientDataJSON), authenticator: text(response.authenticatorData), signature: text(response.signature) };
  };
  const add = async (o) => {
    const { id, response } = await navigator.credentials.create({
      publicKey: {
        challenge: bytes(o.challenge),
        rp: { name: 'Nalanda' },
        user: { id: bytes(o.handle), name: o.username, displayName: o.displayName },
        pubKeyCredParams: o.algorithms.map((alg) => ({ type: 'public-key', alg })),
        excludeCredentials: o.have.map((have) => ({ type: 'public-key', id: bytes(have) })),
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      },
    });
    return {
      id,
      client: text(response.clientDataJSON),
      authenticator: text(response.getAuthenticatorData()),
      publicKey: text(response.getPublicKey()),
      algorithm: response.getPublicKeyAlgorithm(),
    };
  };

  for (const form of document.querySelectorAll('form[data-passkey]')) {
    const adding = form.dataset.passkey === 'add';
    const button = form.querySelector('button');
    const problem = form.querySelector('[data-passkey-problem]');
    const usual = problem.textContent;
    if (supported) form.hidden = false;

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      problem.hidden = true;
      button.disabled = true;
      try {
        const start = await fetch(adding ? '/account/passkeys/start' : '/passkey/start', { method: 'POST', body: adding ? new URLSearchParams({ current: form.elements.current.value }) : null });
        const options = await start.json();
        if (!start.ok) throw Object.assign(new Error('refused'), { said: options.error });
        const answer = await (adding ? add : signIn)(options);
        if (adding) form.elements.current.disabled = true; // checked already: it doesn't travel again
        for (const [name, value] of Object.entries(answer)) form.elements[name].value = value;
        form.submit(); // past this listener
      } catch (error) {
        // closing the browser's own window is a choice, not a problem to report
        if (error.name !== 'NotAllowedError' && error.name !== 'AbortError') {
          problem.textContent = error.said ?? usual;
          problem.hidden = false;
        }
      } finally {
        button.disabled = false;
      }
    });
  }
})();
