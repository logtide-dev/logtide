<script lang="ts">
  import { renderMarkdown } from '$lib/utils/markdown';

  interface Props {
    source: string;
    class?: string;
  }

  let { source, class: className = '' }: Props = $props();

  const html = $derived(renderMarkdown(source));
</script>

<!-- renderMarkdown sanitizes (DOMPurify, tag and attribute allow lists, no images). -->
<div
  class="md-body [overflow-wrap:anywhere] [&_a]:text-primary-text [&_a]:underline [&_blockquote]:border-l-2 [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:font-mono [&_code]:text-[0.9em] [&_h1]:text-base [&_h1]:font-semibold [&_h2]:text-sm [&_h2]:font-semibold [&_h3]:text-sm [&_h3]:font-semibold [&_ol]:list-decimal [&_ol]:pl-5 [&_p+p]:mt-2 [&_p+ul]:mt-1 [&_p+ol]:mt-1 [&_pre]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:border [&_pre]:bg-muted [&_pre]:p-2 [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_table]:my-2 [&_table]:border-collapse [&_td]:border [&_td]:px-2 [&_td]:py-1 [&_th]:border [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_ul]:list-disc [&_ul]:pl-5 {className}"
>
  {@html html}
</div>
