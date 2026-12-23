import { forwardRef, useEffect, useState } from "react";
import {
	AddressBookIcon,
	ArrowsClockwiseIcon,
	BankIcon,
	BellIcon,
	BookOpenIcon,
	BriefcaseIcon,
	BuildingsIcon,
	CalendarIcon,
	ChartBarIcon,
	ChatCircleIcon,
	CheckSquareIcon,
	ClipboardTextIcon,
	ClockCounterClockwiseIcon,
	CreditCardIcon,
	CubeIcon,
	CurrencyDollarIcon,
	DatabaseIcon,
	EnvelopeIcon,
	FileTextIcon,
	FlagIcon,
	FolderIcon,
	GiftIcon,
	GlobeIcon,
	HandshakeIcon,
	HeadsetIcon,
	type Icon,
	type IconProps,
	IdentificationCardIcon,
	LifebuoyIcon,
	LightningIcon,
	ListChecksIcon,
	MapPinIcon,
	MegaphoneIcon,
	NotepadIcon,
	PackageIcon,
	PhoneIcon,
	PlugIcon,
	PuzzlePieceIcon,
	ReceiptIcon,
	ShieldCheckIcon,
	ShoppingCartIcon,
	SquaresFourIcon,
	StarIcon,
	TagIcon,
	TicketIcon,
	TruckIcon,
	UserIcon,
	UsersIcon,
	WalletIcon,
	WrenchIcon,
	WarningIcon,
} from "@phosphor-icons/react";

/**
 * Icons a collection or plugin page can name. Importing all of Phosphor would
 * add megabytes to the bundle, so the choice is this curated set.
 */
export const ICONS: Record<string, Icon> = {
	Users: UsersIcon,
	User: UserIcon,
	AddressBook: AddressBookIcon,
	IdentificationCard: IdentificationCardIcon,
	Buildings: BuildingsIcon,
	Briefcase: BriefcaseIcon,
	Handshake: HandshakeIcon,
	FileText: FileTextIcon,
	ClipboardText: ClipboardTextIcon,
	Notepad: NotepadIcon,
	BookOpen: BookOpenIcon,
	Receipt: ReceiptIcon,
	CreditCard: CreditCardIcon,
	Wallet: WalletIcon,
	Bank: BankIcon,
	CurrencyDollar: CurrencyDollarIcon,
	ArrowsClockwise: ArrowsClockwiseIcon,
	Tag: TagIcon,
	Ticket: TicketIcon,
	Gift: GiftIcon,
	Package: PackageIcon,
	Cube: CubeIcon,
	ShoppingCart: ShoppingCartIcon,
	Truck: TruckIcon,
	Calendar: CalendarIcon,
	ClockCounterClockwise: ClockCounterClockwiseIcon,
	ChatCircle: ChatCircleIcon,
	Envelope: EnvelopeIcon,
	Phone: PhoneIcon,
	Headset: HeadsetIcon,
	Lifebuoy: LifebuoyIcon,
	Megaphone: MegaphoneIcon,
	Bell: BellIcon,
	Flag: FlagIcon,
	Star: StarIcon,
	CheckSquare: CheckSquareIcon,
	ListChecks: ListChecksIcon,
	ChartBar: ChartBarIcon,
	Lightning: LightningIcon,
	MapPin: MapPinIcon,
	Globe: GlobeIcon,
	ShieldCheck: ShieldCheckIcon,
	Database: DatabaseIcon,
	Folder: FolderIcon,
	Wrench: WrenchIcon,
	Plug: PlugIcon,
	PuzzlePiece: PuzzlePieceIcon,
	SquaresFour: SquaresFourIcon,
	Warning: WarningIcon,
};

const lazy = new Map<string, Icon>();
// One chunk per icon, fetched the first time it is drawn; the map itself is a list of loaders.
const PHOSPHOR = import.meta.glob<Record<string, unknown>>("/node_modules/@phosphor-icons/react/dist/csr/*.es.js");
const loaderFor = (name: string) => PHOSPHOR[`/node_modules/@phosphor-icons/react/dist/csr/${name}.es.js`];

/**
 * Any Phosphor icon by name, so a plugin or a workspace can pick one the app
 * does not ship. Until it has loaded the fallback shows.
 */
function lazyIcon(name: string, load: () => Promise<Record<string, unknown>>, fallback: Icon): Icon {
	const key = `${name}|${fallback.displayName ?? ""}`;
	const cached = lazy.get(key);
	if (cached) return cached;
	const resolved: { icon: Icon | null } = { icon: null };
	const Lazy = forwardRef<SVGSVGElement, IconProps>(function LazyIcon(props, ref) {
		const [Found, setFound] = useState<Icon | null>(resolved.icon);
		useEffect(() => {
			if (Found) return;
			let live = true;
			void load().then((mod) => {
				const found = mod[`${name}Icon`];
				if (!live || !found || typeof found !== "object") return;
				resolved.icon = found as Icon;
				setFound(() => found as Icon);
			});
			return () => {
				live = false;
			};
		}, [Found]);
		const Shown = Found ?? fallback;
		return <Shown ref={ref} {...props} />;
	}) as Icon;
	lazy.set(key, Lazy);
	return Lazy;
}

export function iconFor(name: string | null | undefined, fallback: Icon = FolderIcon): Icon {
	if (!name) return fallback;
	const bare = name.replace(/Icon$/, "");
	const load = ICONS[bare] ? undefined : loaderFor(bare);
	return ICONS[bare] ?? (load ? lazyIcon(bare, load, fallback) : fallback);
}
