import assert from "node:assert/strict"
import test from "node:test"

import { isClaimedToday } from "../src/checkin.mjs"

test("isClaimedToday：已领取状态识别", () => {
  assert.equal(isClaimedToday({ claimable: false, status: "CLAIMED" }), true)
  assert.equal(isClaimedToday({ claimable: false, status: "CONFIRMED" }), true)
  assert.equal(isClaimedToday({ claimable: true, status: "CLAIMED" }), false, "还能领就不是已领取")
  assert.equal(isClaimedToday({ claimable: false, status: "OTHER" }), false)
  assert.equal(isClaimedToday(null), false)
})
