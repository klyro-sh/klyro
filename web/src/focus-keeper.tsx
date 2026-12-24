import { Component, type ReactNode } from "react";

export interface FocusKeeperProps {
  /** Whether the focus is to be kept when `at` goes away. It is asked while `at` is still on the page. */
  readonly keeps: (at: Element) => boolean;
  /** Where the focus goes once `lost` is off the page. */
  readonly target: (lost: Element) => HTMLElement | null | undefined;
  readonly children: ReactNode;
}

const openDialog = () => document.querySelector("dialog[open]");

/**
 * Moves the focus to its target when an update takes away what had it. While the action dialog is open that is the
 * control that opened it, and the focus moves once the dialog closes: the view above must call `useActions`, whose host
 * renders its users again as the dialog closes. It keeps what is anywhere on the page, not only what is in its children.
 * A class, since only getSnapshotBeforeUpdate sees the page as it was before React changes it.
 */
export class FocusKeeper extends Component<FocusKeeperProps> {
  /** The last thing clicked outside a dialog: what opened the one that is open. Safari does not focus a clicked button. */
  private clicked: Element | null = null;
  /** What had the focus as the dialog opened: a menu's button, since the menu item that was clicked is gone by then. */
  private before: Element | null = null;
  private lost: Element | null = null;

  private readonly onClick = (event: MouseEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("dialog") == null) this.clicked = target;
  };

  override componentDidMount() {
    document.addEventListener("click", this.onClick, true);
  }

  override componentWillUnmount() {
    document.removeEventListener("click", this.onClick, true);
  }

  override getSnapshotBeforeUpdate(): Element | null {
    if (openDialog() === null) this.before = document.activeElement;
    const at = openDialog() === null || this.clicked?.isConnected !== true ? this.before : this.clicked;
    return at !== null && this.props.keeps(at) ? at : null;
  }

  override componentDidUpdate(_props: FocusKeeperProps, _state: unknown, had: Element | null) {
    if (had !== null && !had.isConnected) this.lost = had;
    if (this.lost === null || openDialog() !== null) return;
    const { lost } = this;
    this.lost = null;
    this.props.target(lost)?.focus();
  }

  override render() {
    return this.props.children;
  }
}
