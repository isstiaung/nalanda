// "Remind me on this device" on Account (ARCH.md §16 #130): asks the browser for a push subscription, then sends its
// address with the form. Turning reminders off needs no script.
(() => {
  const form = document.querySelector('form[data-reminders]');
  if (!form) return;
  const button = form.querySelector('button');
  const say = (problem) => {
    for (const p of form.querySelectorAll('[data-reminders-problem]')) p.hidden = p.dataset.remindersProblem !== problem;
  };
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!supported) return say('unsupported');
    say(null);
    button.disabled = true;
    try {
      if ((await Notification.requestPermission()) !== 'granted') return say('denied');
      const { pushManager } = await navigator.serviceWorker.ready;
      // one made with an older key can't be reused, and subscribing over it throws
      await (await pushManager.getSubscription())?.unsubscribe();
      const { endpoint } = await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: form.dataset.reminders });
      form.elements.endpoint.value = endpoint;
      form.submit(); // past this listener
    } catch {
      say('failed');
    } finally {
      button.disabled = false;
    }
  });
})();
