/** Save original artifact bytes through the browser and release the temporary URL. @module */
export function createArtifactDownloader() {
  const urls = new Map<string, ReturnType<typeof setTimeout>>()
  return {
    save(base64: string, filename: string): void {
      const bytes = Uint8Array.from(atob(base64), character => character.charCodeAt(0))
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }))
      urls.set(url, setTimeout(() => { URL.revokeObjectURL(url); urls.delete(url) }, 1000))
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      document.body.append(link)
      try { link.click() } finally { link.remove() }
    },
    dispose(): void {
      for (const [url, timer] of urls) { clearTimeout(timer); URL.revokeObjectURL(url) }
      urls.clear()
    },
  }
}
