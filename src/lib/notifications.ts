/**
 * Notification helpers prioritizing ServiceWorkerRegistration.showNotification()
 * (required on Android Chrome, which blocks page-level `new Notification()`),
 * with safe fallback to `window.Notification`.
 */

async function getActiveRegistration(): Promise<ServiceWorkerRegistration | undefined> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    return undefined;
  }

  let reg: ServiceWorkerRegistration | undefined;
  if (typeof navigator.serviceWorker.getRegistration === "function") {
    reg =
      (await navigator.serviceWorker.getRegistration("/")) ??
      (await navigator.serviceWorker.getRegistration());
  }

  if ((!reg || !reg.active) && navigator.serviceWorker.ready) {
    const readyReg = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<undefined>((resolve) => window.setTimeout(() => resolve(undefined), 600)),
    ]);
    if (readyReg) reg = readyReg;
  }

  return reg;
}

export async function requestNotificationPermission(): Promise<
  NotificationPermission | "unsupported"
> {
  if (typeof window === "undefined" || !("Notification" in window)) {
    return "unsupported";
  }

  if ("serviceWorker" in navigator) {
    try {
      const existing =
        typeof navigator.serviceWorker.getRegistration === "function"
          ? ((await navigator.serviceWorker.getRegistration("/")) ??
            (await navigator.serviceWorker.getRegistration()))
          : undefined;
      if (!existing && typeof navigator.serviceWorker.register === "function") {
        void navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
      }
    } catch {
      // Ignore SW lookup failures during permission request
    }
  }

  if (Notification.permission === "default") {
    try {
      return await Notification.requestPermission();
    } catch {
      return Notification.permission;
    }
  }

  return Notification.permission;
}

export async function showNotification(
  title: string,
  options?: NotificationOptions,
): Promise<boolean> {
  if (typeof window === "undefined" || !("Notification" in window)) {
    return false;
  }
  if (Notification.permission !== "granted") {
    return false;
  }

  const mergedOptions: NotificationOptions = {
    icon: "/icon-192.png",
    badge: "/icon-192.png",
    ...options,
  };

  try {
    const reg = await getActiveRegistration();
    if (reg && typeof reg.showNotification === "function") {
      await reg.showNotification(title, mergedOptions);
      return true;
    }
  } catch {
    // Fall back to window.Notification if SW showNotification is unavailable
  }

  try {
    new Notification(title, mergedOptions);
    return true;
  } catch {
    return false;
  }
}
