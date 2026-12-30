/** The domain of AWS for a region. China and the European Sovereign Cloud have
 * their own. */
export const awsDomain = (region: string): string => {
  if (region.startsWith("cn-")) return "amazonaws.com.cn";
  return region.startsWith("eusc-") ? "amazonaws.eu" : "amazonaws.com";
};
