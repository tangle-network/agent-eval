import { expect, it } from 'vitest'
import { loadTask } from '../../scripts/tb-gated-stop/container'
import { immutableImageId, verifyStopPointImage } from '../../scripts/tb-repair-image'

it('refuses an unpublished task at fixture admission before asking Docker for an image', async () => {
  await expect(loadTask('missing-from-the-published-repair-lock')).rejects.toThrow('not locked')
})

it('requires the cached stop point to match its immutable image, base and recorded tag', () => {
  const base = `sha256:${'a'.repeat(64)}`
  const snapshot = `sha256:${'b'.repeat(64)}`
  const other = `sha256:${'c'.repeat(64)}`
  const tag = 'tbfl/stop:example'
  const receipt = { image: tag, baseImageId: base, imageId: snapshot }
  expect(() => verifyStopPointImage(receipt, base, tag, snapshot)).not.toThrow()
  expect(() => verifyStopPointImage(receipt, other, tag, snapshot)).toThrow('identity differs')
  expect(() => verifyStopPointImage(receipt, base, tag, other)).toThrow('identity differs')
  expect(() => verifyStopPointImage(receipt, base, 'tbfl/stop:moved', snapshot)).toThrow(
    'identity differs',
  )
  expect(() => immutableImageId(tag)).toThrow('immutable Docker image ID')
})
