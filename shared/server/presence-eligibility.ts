// Age category is private trusted messaging-profile data. Neither preference
// updates nor socket input can create or verify that profile.
export function presencePublisherEligibilitySql(account = "account", profile = "profile"): string {
  if (![account, profile].every((alias) => /^[a-z_][a-z0-9_]*$/.test(alias))) throw new Error("Invalid internal presence query configuration.");
  return `(${profile}."ageCategory"='adult' AND ${profile}."messagingStatus"='enabled'
    AND ${account}.role IN ('student','tutor','parent_guardian')
    AND (${account}.role<>'tutor' OR ${profile}."tutorVerificationStatus"='verified')
    AND (${account}.banned IS DISTINCT FROM TRUE OR ${account}."banExpires"<=clock_timestamp()))`;
}
