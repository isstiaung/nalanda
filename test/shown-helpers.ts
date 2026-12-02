// A page as a browser with JavaScript opens it since ARCH.md §16 #120. A GET writes nothing, so the pages that used
// to mark themselves seen, or pull connections' news, as they were opened carry a form instead
// (form[data-shown-post]) and public/shown.js posts it once the page is visible. A test that opens such a page and
// expects what opening it used to do sends that POST too — the form's own fields, to the form's own address, asking
// for JSON as the script does.
export type ShownForm = { action: string; fields: Record<string, string> };

/** The forms a page carries for public/shown.js, as the script reads them. */
export function shownForms(html: string): ShownForm[] {
  const forms: ShownForm[] = [];
  for (const m of html.matchAll(/<form method="post" action="([^"]+)" data-shown-post[^>]*>([\s\S]*?)<\/form>/g)) {
    const fields: Record<string, string> = {};
    for (const f of m[2]!.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"\/?>/g)) fields[f[1]!] = f[2]!.replaceAll('&amp;', '&');
    forms.push({ action: m[1]!, fields });
  }
  return forms;
}

/** What the script sends for one form: the headers and body of its POST. */
export const shownPost = (form: ShownForm, cookie: string, origin: string): RequestInit => ({
  method: 'POST',
  headers: { cookie, origin, 'sec-fetch-site': 'same-origin', accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(form.fields).toString(),
  redirect: 'manual',
});
