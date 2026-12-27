/** Display label for a member row (display name preferred, then username). */
export function memberDisplayName(member: {
  displayName?: string | null;
  username?: string | null;
}): string {
  return (member.displayName || member.username || 'Member').trim() || 'Member';
}

/** Label for a character option that already has another seat holder. */
export function memberCharacterOptionLabel(
  characterName: string,
  holderName: string | null,
): string {
  return holderName ? `${characterName} (${holderName})` : characterName;
}
