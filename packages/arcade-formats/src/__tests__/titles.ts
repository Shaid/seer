/** Ban list for the shared packages: ids and names of the consumers' game titles. The only file here that may name them. */
const TITLES =
  /ddsom|ddtod|blktiger|black ?tiger|golden ?axe|\bga2\b|final ?fight|knights|\bwof\b|tmnt|double ?dragon|ddragon|street ?fighter|\bs?sf2|\bhsf2|sfa3|sfiii|garou|\bkof|samsho|lastbl|wakuwaku|wakuwak7|\bsvc\b|mvsc|vsav|vhunt|redearth|mystara|tower of doom|\bavsp\b|batcir|ctribe|\bryu\b|dungeons? ?(&|and) ?dragons/i;

export function findTitles(text: string): string[] {
  return text.split('\n').filter((line) => TITLES.test(line));
}
