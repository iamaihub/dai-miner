/**
 * The only unpaid model call is desktop private mode: a localhost socket and
 * private:true. Every other /chat/ask or /embed/ask is HTTP 402 and must not
 * run the model.
 */
export function unpaidModelCallRefusal({ local, isPrivate }) {
  if (local && isPrivate === true) return null;
  return {
    status: 402,
    code: 'FEE_REQUIRED',
    error: 'A model call requires a signed fee. The only unpaid call is private:true from localhost.',
  };
}
