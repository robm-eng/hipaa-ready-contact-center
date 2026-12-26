// Button selectors shared by the softphone browser tests. The sidebar
// callbacks list renders "Call back" buttons before the dialer's "Call" button
// in the DOM, so a plain /^Call\b/ matches and clicks the wrong button.
"use strict";

const CALL_BUTTON_NAME = /^Call(?! back)\b/i;

function isCallButtonText(text) {
  return CALL_BUTTON_NAME.test(String(text || "").replace(/\s+/g, " ").trim());
}

module.exports = { CALL_BUTTON_NAME, isCallButtonText };
