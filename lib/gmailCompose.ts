// lib/gmailCompose.ts
//
// Opens a pre-filled email to ACAD from the student's own Gmail, so requests
// (EAP redress, SR disputes) land straight in ACAD's inbox, sent by the
// student. The portal sends nothing itself and never knows whether the
// student actually pressed Send.
//
// Not mailto: — mailto: defers to whatever mail client the OS/browser has
// registered as default (Outlook on some desktops, an arbitrary app picker
// on mobile), which we can't control per-device. Instead we target Gmail
// directly: the web compose UI on desktop, and the Gmail app's own deep-link
// scheme on mobile — both using whichever Google account is already signed
// in, which for these students is their @iimu.ac.in account from portal login.

export type GmailLinks = { web: string; iosApp: string; androidIntent: string };

/** ACAD's inbox for a batch: "MBA 2025-27" -> acad.2025@iimu.ac.in ('' if no year). */
export function acadEmailFor(batchLabel: string): string {
  const year = batchLabel.match(/\d{4}/)?.[0] ?? '';
  return year ? `acad.${year}@iimu.ac.in` : '';
}

export function gmailComposeLinks({
  to,
  subject,
  body,
  studentEmail
}: {
  to: string;
  subject: string;
  body: string;
  studentEmail: string;
}): GmailLinks {
  // No fs=1 (full-screen compose) — that mode hides Gmail's normal chrome,
  // including the account-switcher avatar, so students couldn't tell which
  // signed-in account they were about to send from.
  const composeUrl = `https://mail.google.com/mail/?view=cm&to=${encodeURIComponent(to)}&su=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;

  // Routing through Google's own AccountChooser rather than tacking
  // authuser=<email> onto the mail.google.com URL directly: the latter is
  // undocumented and races with Gmail's own account-resolution redirect on a
  // cold tab (it can render with the wrong/default account before the
  // switch finishes — this was exactly the "works the 2nd time, not the
  // 1st" bug). AccountChooser explicitly switches identity first, then
  // redirects to `continue`, so there's no race.
  const web = `https://accounts.google.com/AccountChooser?Email=${encodeURIComponent(studentEmail)}&continue=${encodeURIComponent(composeUrl)}`;

  // googlegmail:// is the Gmail app's compose deep-link scheme on iOS only —
  // the Android Gmail app doesn't register it at all.
  const iosApp = `googlegmail:///co?to=${encodeURIComponent(to)}&subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;

  // Android: Chrome's intent: syntax, targeting the Gmail package explicitly
  // via a mailto payload. No "//" after "intent:" — mailto: URIs have no
  // authority component (mailto:addr, not mailto://addr), and Chrome carries
  // whatever's there straight into the reconstructed mailto: URI; including
  // "//" produced "mailto://addr", which Gmail parsed as "//addr" literally.
  // Chrome resolves the "app not installed" fallback natively via
  // S.browser_fallback_url — no timeout guessing needed.
  const androidIntent = `intent:${encodeURIComponent(to)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}#Intent;scheme=mailto;package=com.google.android.gm;S.browser_fallback_url=${encodeURIComponent(web)};end`;

  return { web, iosApp, androidIntent };
}

// Deep-links into the Gmail app on mobile. Android and iOS need different
// mechanisms (see gmailComposeLinks); Android's intent: URLs fall back to
// web automatically, so only iOS needs the manual timeout/blur fallback
// trick (falls back to Gmail web in a new tab if the app isn't installed,
// detected by whether the page is still focused shortly after — a real app
// switch blurs the tab before the timer fires).
export function openGmailCompose(links: GmailLinks) {
  const ua = navigator.userAgent;

  if (/Android/i.test(ua)) {
    window.location.href = links.androidIntent;
    return;
  }

  if (/iPhone|iPad|iPod/i.test(ua)) {
    const fallback = setTimeout(() => window.open(links.web, '_blank'), 1500);
    window.addEventListener('blur', () => clearTimeout(fallback), { once: true });
    window.location.href = links.iosApp;
    return;
  }

  window.open(links.web, '_blank');
}
