// Keep the captured, watermarked files alongside the prototype's local records.
function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('renovation-waterproof-media', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('files');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function saveWaterproofMedia(files) {
  const db = await openDatabase();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('files', 'readwrite');
      tx.oncomplete = resolve;
      tx.onabort = () => reject(new Error('现场影像未能保存到本机，请检查浏览器存储空间'));
      for (const { key, blob } of files) tx.objectStore('files').put(blob, key);
    });
  } finally {
    db.close();
  }
}

class WaterproofMedia extends HTMLElement {
  async connectedCallback() {
    const { key, kind, name } = this.dataset;
    try {
      const db = await openDatabase();
      let blob;
      try {
        blob = await new Promise((resolve, reject) => {
          const request = db.transaction('files').objectStore('files').get(key);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
      } finally {
        db.close();
      }
      if (!this.isConnected) return;
      if (!blob) throw Error();
      this.url = URL.createObjectURL(blob);
      if (kind === 'video') {
        const video = document.createElement('video');
        video.src = this.url;
        video.controls = true;
        this.replaceChildren(video);
      } else {
        const link = document.createElement('a'), img = document.createElement('img');
        link.href = img.src = this.url;
        link.target = '_blank';
        link.rel = 'noopener';
        img.alt = name;
        link.append(img);
        this.replaceChildren(link);
      }
    } catch {
      this.textContent = name + '（本机无法读取影像）';
    }
  }
  disconnectedCallback() {
    if (this.url) URL.revokeObjectURL(this.url);
  }
}
customElements.define('waterproof-media', WaterproofMedia);
