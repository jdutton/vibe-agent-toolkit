/** Which plugins the marketplaces of one run have led to: several can list one plugin, and one can lead back to another. */
import { placesUnder } from '@vibe-agent-toolkit/utils/io';

export class Visits {
  private readonly met = new Set<string>();
  /** The marketplaces whose plugins are being audited now, by where they are. */
  private readonly underWay = new Set<string>();
  private readonly placeOf: (path: string) => string;

  /**
   * @param root - The invocation scan root
   * @param bySpelling - Whether each spelling of a directory is a visit of its own: so it is where `--exclude` may leave
   *   out what one spelling reports, and not what another does. What both report is said once, by the merge.
   */
  constructor(root: string, private readonly bySpelling: boolean) {
    this.placeOf = placesUnder(root);
  }

  /** Whether a directory is met for the first time. One whose plugins are being audited now never is, or a link back would not end. */
  isFirst(directory: string): boolean {
    if (this.underWay.has(this.placeOf(directory))) return false;
    return this.met.size < this.met.add(this.bySpelling ? directory : this.placeOf(directory)).size;
  }

  /** Audit the plugins of the marketplace at `directory`. */
  async within(directory: string, work: () => Promise<void>): Promise<void> {
    this.isFirst(directory);
    const place = this.placeOf(directory);
    this.underWay.add(place);
    await work();
    this.underWay.delete(place);
  }
}
