/** Telegram and the monitor both confirm successful delivery in the JSON response. */
export async function responseHasReceipt(response: Response, field: 'ok' | 'recorded'): Promise<boolean> {
  if (!response.ok) {
    await response.body?.cancel();
    return false;
  }
  const receipt: unknown = await response.json();
  return typeof receipt === 'object' && receipt !== null && (receipt as Record<string, unknown>)[field] === true;
}
