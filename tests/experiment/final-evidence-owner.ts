// A separate campaign owner opens the real store before the parent releases the contenders.
import { once } from 'node:events'
import {
  type FinalEvidenceReservation,
  openFinalEvidenceLedger,
} from '../../src/experiment/final-evidence'

async function reserve() {
  const ledger = openFinalEvidenceLedger({ path: process.argv[2]! })
  const start = once(process, 'message')
  process.send!('ready')
  const [reservation] = await start
  const result = await ledger.reserve(reservation as FinalEvidenceReservation)
  process.send!(result, () => process.disconnect!())
}
void reserve()
