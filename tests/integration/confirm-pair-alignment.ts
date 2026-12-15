import { expect, type Locator } from "@playwright/test";

/** Confirm and Cancel share a height and a vertical midline in their row. */
export async function expectConfirmCancelAligned(
  confirm: Locator,
  cancel: Locator,
): Promise<void> {
  const confirmBox = await confirm.boundingBox();
  const cancelBox = await cancel.boundingBox();
  expect(confirmBox, "confirm button box").not.toBeNull();
  expect(cancelBox, "cancel button box").not.toBeNull();
  expect(Math.abs(confirmBox!.height - cancelBox!.height)).toBeLessThanOrEqual(2);
  const confirmMid = confirmBox!.y + confirmBox!.height / 2;
  const cancelMid = cancelBox!.y + cancelBox!.height / 2;
  expect(Math.abs(confirmMid - cancelMid)).toBeLessThanOrEqual(2);
}
