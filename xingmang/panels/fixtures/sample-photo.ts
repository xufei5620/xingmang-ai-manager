import wheel from '../assets/samples/pottery-wheel.webp'

/** 示例照片。界面稿那张按 1100×733 摆，这里也画成一样大。 */
export async function drawSamplePhoto(): Promise<File> {
  const image = new Image()
  image.src = wheel
  await image.decode()
  const canvas = document.createElement('canvas')
  canvas.width = 1100
  canvas.height = 733
  canvas.getContext('2d')?.drawImage(image, 0, 0, 1100, 733)
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', .95))
  return new File(blob ? [blob] : [], 'photo.jpg', { type: 'image/jpeg' })
}
