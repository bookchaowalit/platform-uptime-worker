/** Telegram accepts a request only when both the HTTP response and its JSON receipt succeed. */
export async function telegramAccepted(response: Response): Promise<boolean> {
  if (!response.ok) {
    await response.body?.cancel();
    return false;
  }
  const receipt: unknown = await response.json();
  return typeof receipt === 'object' && receipt !== null && 'ok' in receipt && receipt.ok === true;
}
