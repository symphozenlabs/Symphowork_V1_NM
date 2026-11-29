<script lang="ts">
 import type { Snippet } from 'svelte';
 let {
  open = $bindable(false),
  title,
  subtitle,
  children,
  footer,
  size,
  class: className = '',
  lockScroll = false,
  preventClose = false,
  closeOnBackdrop = true,
  onclose,
 }: {
  open?: boolean;
  title: string;
  subtitle?: string;
  children?: Snippet;
  footer?: Snippet;
  size?: 'sm' | 'md' | 'lg' | 'xl' | '2xl' | '3xl' | '4xl';
  class?: string;
  lockScroll?: boolean;
  preventClose?: boolean;
  closeOnBackdrop?: boolean;
  onclose?: () => void;
 } = $props();

 const sizeClasses: Record<'sm' | 'md' | 'lg' | 'xl' | '2xl' | '3xl' | '4xl', string> = {
  sm: 'max-w-md',
  md: 'max-w-lg',
  lg: 'max-w-xl',
  xl: 'max-w-2xl',
  '2xl': 'max-w-2xl',
  '3xl': 'max-w-3xl',
  '4xl': 'max-w-4xl',
 };

 const hasExplicitMaxWidth = $derived(/\bmax-w-/.test(className));
 const widthClass = $derived(size ? sizeClasses[size] : hasExplicitMaxWidth ? '' : 'max-w-xl');

 let dialog: HTMLDialogElement;
 let previousFocus: HTMLElement | null = null;
 let wasOpen = false;

 function requestClose() {
  if (!open || preventClose) return;
  open = false;
  onclose?.();
 }

 $effect(() => {
  if (!dialog) return;
  if (open && !wasOpen) {
   wasOpen = true;
   previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
   if (!dialog.open) dialog.showModal();
  } else if (!open && wasOpen) {
   wasOpen = false;
   if (dialog.open) dialog.close();
   const target = previousFocus;
   previousFocus = null;
   if (target?.isConnected) {
    queueMicrotask(() => target.focus());
   }
  }
 });

 $effect(() => {
  if (!open || !lockScroll) return;
  const previousOverflow = document.body.style.overflow;
  document.body.style.overflow = 'hidden';
  return () => { document.body.style.overflow = previousOverflow; };
 });
</script>
<dialog
 bind:this={dialog}
 aria-label={title}
 class={['m-auto max-h-[90vh] w-[calc(100%-2rem)] overflow-hidden rounded-2xl border border-border bg-surface p-0 text-foreground shadow-2xl backdrop:bg-slate-900/55 backdrop:backdrop-blur-[1px] focus:outline-none open:flex open:flex-col', widthClass, className].filter(Boolean).join(' ')}
 onclose={() => { if (open && !preventClose) requestClose(); }}
 oncancel={(e) => { e.preventDefault(); requestClose(); }}
 onclick={(e) => { if (e.target === dialog && closeOnBackdrop) requestClose(); }}
 onkeydown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); requestClose(); } }}
>
 <div class="shrink-0 flex items-start justify-between gap-4 border-b border-border/70 bg-surface px-6 py-4">
  <div class="min-w-0">
   <h2 class="text-lg font-bold tracking-tight text-foreground">{title}</h2>
   {#if subtitle}
    <p class="mt-0.5 text-sm leading-snug text-muted">{subtitle}</p>
   {/if}
  </div>
  <button
   type="button"
   disabled={preventClose}
   class="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted transition-colors hover:bg-slate-100 hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:pointer-events-none disabled:opacity-40 cursor-pointer"
   aria-label="Close dialog"
   onclick={requestClose}
  >
   <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
  </button>
 </div>
 <div class="min-h-0 flex-1 overflow-y-auto px-6 py-5">
  {@render children?.()}
 </div>
 {#if footer}
  <div class="shrink-0 border-t border-border/70 bg-slate-50/70 px-6 py-4">
   {@render footer()}
  </div>
 {/if}
</dialog>
