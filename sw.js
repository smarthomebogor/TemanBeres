// menampilkan notifikasi balasan dan membuka web saat diketuk
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(
    clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((w) => (w[0] ? w[0].focus() : clients.openWindow(e.notification.data || "./")))
  );
});
