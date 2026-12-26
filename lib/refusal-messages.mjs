// Plain-language messages shown to staff when a call or staff phone is refused.
// Codes, statuses and rules are unchanged. Every message has one home here.

export const AI_TEST_NUMBER_MESSAGE =
  "This is one of our AI test numbers. It can only be called while test mode is on.";
export const OTHER_APP_NUMBER_MESSAGE =
  "This number belongs to another app and can't be called from here. Use a different number.";
export const SAMPLE_555_MESSAGE =
  "This is a made-up sample number (555), so it can't be called. Use a real phone number instead.";

export const DESTINATION_REQUIRED_MESSAGE = "Enter a phone number to call.";
export const SIP_ADDRESS_INVALID_MESSAGE =
  "That address doesn't look right. Check it and try again.";
export const PHONE_NUMBER_INVALID_MESSAGE =
  "Enter a full phone number with + and the country code. Check it and try again.";
export const PREMIUM_NUMBER_MESSAGE =
  "Calls to premium-rate numbers aren't allowed here. Try a different number.";
export const NOT_ALLOWLISTED_MESSAGE =
  "This number isn't allowed for outbound calls. Ask an admin to add it to the allowed list.";

export const STAFF_PHONE_AI_ASSISTANT_MESSAGE =
  "That number is used by an AI assistant, not a staff phone. Enter a phone a person answers.";
export const STAFF_PHONE_LOOKUP_FAILED_MESSAGE =
  "We couldn't check this number right now. Try again before saving.";
export const STAFF_PHONE_INVALID_MESSAGE =
  "That isn't a valid staff phone. Enter a phone number a person answers.";
export const STAFF_PHONE_KIND_MESSAGE = "Choose a phone number.";
export const STAFF_PHONE_REQUIRED_MESSAGE = "Enter a staff phone number.";
export const STAFF_PHONE_FORMAT_MESSAGE =
  "Enter a full phone number with + and the country code.";
export const STAFF_PHONE_SIP_FORMAT_MESSAGE =
  "Enter a valid address.";

export const BROWSER_CALLING_NOT_SETUP_MESSAGE =
  "Browser calling is not set up. Ask an admin to turn it on in Setup.";
export const CALLING_NOT_SETUP_MESSAGE =
  "Calling is not set up yet. Ask an admin to finish Setup and try again.";
export const CALL_NOT_AVAILABLE_MESSAGE =
  "You need to be Available to place a call. Change your status to Available and try again.";
export const FINISH_WRAP_UP_MESSAGE = "Finish wrap-up before placing a new call.";
export const ALREADY_ON_CALL_MESSAGE =
  "You are already on a call. Hang up before placing another call.";
export const NO_STAFF_PHONE_SAVED_MESSAGE =
  "No staff phone is saved yet. Add one in Setup before placing a call.";
export const STAFF_PHONE_BUSY_MESSAGE =
  "This staff phone is already on a call. Try again when that call ends.";
export const CALLBACK_PHONE_FORMAT_MESSAGE =
  "Enter a full call-back number with + and the country code.";

export const HANGUP_RETRYING_MESSAGE =
  "Hang-up didn't go through. Trying again.";
export const HANGUP_MAYBE_CONNECTED_MESSAGE =
  "The caller may still be connected. Try hanging up again.";

export const TEST_CALLER_REQUIRED_MESSAGE =
  "This call is not from an AI test number, so it can't be connected to one. Only test numbers can connect in test mode.";
export const TEST_RUN_CALLS_USED_MESSAGE =
  "This test run has used all of its calls. Start a new test run to keep testing.";
export const TEST_CALL_RING_LIMIT_MESSAGE =
  "This test call has rung too many times. Start a new call to try again.";

export const TRANSFER_STEP_CHANGED_MESSAGE =
  "That step already changed. Look at the screen and try again.";
export const TRANSFER_NOT_OWNER_MESSAGE =
  "Only the person who owns this call can do that.";
export const TRANSFER_IN_PROGRESS_MESSAGE =
  "Finish the current transfer before starting another.";
export const TRANSFER_NOT_READY_MESSAGE =
  "That person or line isn’t ready right now.";
export const TRANSFER_PERSON_BUSY_MESSAGE =
  "That person just became busy. The caller is still with you.";
export const TRANSFER_NOT_CONNECTED_MESSAGE =
  "They aren’t connected yet. Try again in a moment.";
export const TRANSFER_NOT_ENDED_MESSAGE = "That part of the call hasn’t ended yet.";
export const TRANSFER_ACTION_UNAVAILABLE_MESSAGE =
  "That action isn’t available on this screen.";
export const TRANSFERS_OFF_MESSAGE =
  "Transfers are turned off right now. Keep helping the caller on this call.";
export const TRANSFER_FAILED_MESSAGE = "That didn’t work. Try again.";

export const COPY_NUMBER_NOT_ALLOWED_MESSAGE =
  "This test copy only allows calls and messages with its own test numbers.";
export const COPY_LIVE_LINE_MESSAGE =
  "The live line can't be used in a test copy.";
export const COPY_CALL_LIMIT_MESSAGE =
  "This test copy has reached its call limit for this version.";
export const COPY_DOLLAR_LIMIT_MESSAGE =
  "This test copy has reached its cost limit for this version.";
export const COPY_CONCURRENT_LIMIT_MESSAGE =
  "This test copy already has the most calls it allows at once.";
export const COPY_TIME_LIMIT_MESSAGE =
  "This test copy limits each call to 5 minutes.";
export const COPY_LIVE_TARGET_MESSAGE =
  "A test copy can't point at the live site or database.";
export const COPY_LIVE_DB_MESSAGE =
  "A test copy can't start on a database that holds live-site rows.";
export const COPY_RECORDING_MESSAGE =
  "Recording is off on a test copy until it has its own storage bucket.";
export const COPY_BUSY_MESSAGE =
  "Another run is in progress right now. Wait until QUIET is gone and no other calls are active.";
export const COPY_NOT_READY_MESSAGE =
  "This test copy is not ready yet. Check the copy setup and try again.";
export const COPY_ACCOUNT_ACTION_MESSAGE =
  "Account setup changes are turned off on a test copy.";

export const REQUEST_NOT_SENT_MESSAGE = "That did not go through. Try again.";
export const REQUEST_NOT_CONFIRMED_MESSAGE =
  "That could not be confirmed. Check the refreshed status before retrying.";
export const REQUEST_STALE_MESSAGE =
  "This item changed. Check its current status before trying again.";
export const REQUEST_DECLINED_MESSAGE =
  "Request declined. Check the fields and current call state.";
export const REQUEST_NOT_CONFIRMED_SUFFIX =
  " could not be confirmed. Check the refreshed status before retrying.";
