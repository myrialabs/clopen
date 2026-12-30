<!--
  An HTML file rendered as a page. It runs in a sandboxed frame with an
  opaque origin: its scripts run, but they can't reach Clopen, its storage or
  its session. Relative links to the page's own CSS or images don't resolve —
  this is the markup itself, not a web server; Preview Browser serves sites.
-->
<script lang="ts">
	import { sandboxDocument } from '$frontend/utils/sandbox-frame';

	interface Props {
		content: string;
		title: string;
	}

	const { content, title }: Props = $props();
</script>

<iframe
	{title}
	use:sandboxDocument={content}
	sandbox="allow-scripts allow-forms allow-modals allow-popups"
	referrerpolicy="no-referrer"
	class="block w-full h-full border-0 bg-white"
></iframe>
