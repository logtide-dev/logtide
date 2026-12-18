import { Dialog as DialogPrimitive } from "bits-ui";

import Title from "../dialog/dialog-title.svelte";
import Description from "../dialog/dialog-description.svelte";
import Content from "./sheet-content.svelte";

const Root = DialogPrimitive.Root;
const Trigger = DialogPrimitive.Trigger;
const Close = DialogPrimitive.Close;
const Portal = DialogPrimitive.Portal;

export {
	Root,
	Title,
	Description,
	Content,
	Trigger,
	Close,
	Portal,
	//
	Root as Sheet,
	Title as SheetTitle,
	Description as SheetDescription,
	Content as SheetContent,
	Trigger as SheetTrigger,
	Close as SheetClose,
};
