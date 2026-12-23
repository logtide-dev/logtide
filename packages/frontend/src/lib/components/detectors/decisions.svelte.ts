import { detectorsAPI, type AddressDecision, type DetectorAddress, type KnownPlace } from '$lib/api/detectors';
import { toastStore } from '$lib/stores/toast';
import { placeName } from './detector-text';

export const DECISIONS: Record<AddressDecision, { label: string; button: string; consequence: string; confirm: string }> = {
  office: {
    label: 'Office',
    button: 'Office',
    consequence:
      'It is a real place of your organization. Sign-ins from it are still compared with the others, and LogTide stops asking about it.',
    confirm: 'Mark as office',
  },
  vpn: {
    label: 'VPN or proxy',
    button: 'VPN or proxy',
    consequence:
      'Its place means nothing, so sign-ins from it are no longer compared. Someone attacking through it would not be seen by this detector.',
    confirm: 'Mark as VPN or proxy',
  },
  attack: {
    label: 'Attack',
    button: 'This was an attack',
    consequence:
      'Every later impossible journey that involves this address is treated as serious: it is filed under the user it touches and is never silenced. It does not block the address: do that where the sign-in happens.',
    confirm: 'Mark as attack',
  },
};

export const CHOICES = ['office', 'vpn', 'attack'] as const;

interface Question {
  title: string;
  description: string;
  label: string;
  run: () => Promise<unknown>;
}

/**
 * What an impossible travel detector asks a person, and what was answered: read once, shown in two
 * parts of the page. Every answer says what it will do before it is given.
 */
export class Decisions {
  addresses = $state.raw<DetectorAddress[]>([]);
  places = $state.raw<KnownPlace[]>([]);
  error = $state('');

  pending = $derived(this.addresses.filter((a) => a.status === 'pending'));
  decided = $derived(this.addresses.filter((a) => a.status !== 'pending'));
  proposed = $derived(this.places.filter((p) => p.status === 'proposed'));
  confirmed = $derived(this.places.filter((p) => p.status === 'confirmed'));

  question = $state.raw<Question | null>(null);
  asking = $state(false);

  private organizationId: string;
  private detectorId: string;

  constructor(organizationId: string, detectorId: string) {
    this.organizationId = organizationId;
    this.detectorId = detectorId;
  }

  /** Never throws: what went wrong is in `error`. */
  load = async (): Promise<void> => {
    try {
      const [addresses, places] = await Promise.all([
        detectorsAPI.addresses(this.organizationId, this.detectorId),
        detectorsAPI.knownPlaces(this.organizationId, this.detectorId),
      ]);
      this.addresses = addresses;
      this.places = places;
      this.error = '';
    } catch (e) {
      this.error = e instanceof Error ? e.message : 'Could not load what waits for a decision';
    }
  };

  confirm = async (): Promise<void> => {
    try {
      await this.question?.run();
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not save the decision');
      throw e;
    }
    toastStore.success('Saved. It applies to sign-ins from now on.');
    await this.load();
  };

  private ask(title: string, description: string, label: string, run: () => Promise<unknown>) {
    this.question = { title, description, label, run };
    this.asking = true;
  }

  decide(ip: string, status: AddressDecision) {
    const { label, consequence, confirm } = DECISIONS[status];
    this.ask(`${label}: ${ip}`, consequence, confirm, () => detectorsAPI.decideAddress(this.organizationId, this.detectorId, ip, status));
  }

  notNow(a: DetectorAddress) {
    this.ask(`Not now: ${a.ip}`, 'Nothing is marked. The question goes away, and the next alert asks it again.', 'Set aside', () =>
      detectorsAPI.removeAddress(this.organizationId, this.detectorId, a.id),
    );
  }

  takeBack(a: DetectorAddress) {
    this.ask(`Take back: ${a.ip}`, 'The address is judged like any other again.', 'Take back', () =>
      detectorsAPI.removeAddress(this.organizationId, this.detectorId, a.id),
    );
  }

  confirmPlace(user: string, pair: [string, string]) {
    this.ask(
      `Known place for ${user}`,
      `For 180 days, a journey between ${placeName(pair[0])} and ${placeName(pair[1])} by ${user} raises no alert, in either direction. A stolen password used from one of them would not be noticed.`,
      'Confirm known place',
      () => detectorsAPI.confirmPlace(this.organizationId, this.detectorId, user, pair),
    );
  }

  removePlace(p: KnownPlace) {
    this.ask('Remove known place', 'This journey can raise an alert again.', 'Remove', () =>
      detectorsAPI.removePlace(this.organizationId, this.detectorId, p.id),
    );
  }

  forget(user: string) {
    this.ask(
      `Forget ${user}`,
      'Deletes the stored places of their sign-ins and their known places. Detections and incidents stay until your retention removes them. It cannot be undone.',
      'Delete what is stored',
      () => detectorsAPI.eraseUser(this.organizationId, this.detectorId, user),
    );
  }
}
