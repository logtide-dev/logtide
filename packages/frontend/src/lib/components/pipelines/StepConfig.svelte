<script lang="ts">
  import type { PipelineStep } from '$lib/api/log-pipeline';
  import Input from '$lib/components/ui/input/input.svelte';
  import Label from '$lib/components/ui/label/label.svelte';
  import { Switch } from '$lib/components/ui/switch';
  import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '$lib/components/ui/select';

  interface Props {
    step: PipelineStep;
    onUpdate: (s: PipelineStep) => void;
    readonly?: boolean;
  }
  let { step, onUpdate, readonly = false }: Props = $props();

  // A pipeline can hold many steps of one type: ids must differ.
  const uid = $props.id();

  const geoPrefix = $derived(step.target || 'geo');

  function updateHit(patch: { hostField?: string; roleField?: string }) {
    const next = { ...(step.hit ?? {}), ...patch };
    if (!next.hostField) delete next.hostField;
    if (!next.roleField) delete next.roleField;
    onUpdate({ ...step, hit: next });
  }
</script>

<div class="space-y-3">
  {#if step.type === 'parser'}
    <div class="space-y-1.5">
      <Label for="{uid}-parser">Parser format</Label>
      <Select
        type="single"
        disabled={readonly}
        value={step.parser ?? 'nginx'}
        onValueChange={(v) => { if (v) onUpdate({ ...step, parser: v as PipelineStep['parser'] }); }}
      >
        <SelectTrigger id="{uid}-parser">
          <SelectValue>{step.parser ?? 'nginx'}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="nginx">nginx</SelectItem>
          <SelectItem value="apache">apache</SelectItem>
          <SelectItem value="syslog">syslog</SelectItem>
          <SelectItem value="logfmt">logfmt</SelectItem>
          <SelectItem value="odoo">odoo</SelectItem>
          <SelectItem value="json">json</SelectItem>
        </SelectContent>
      </Select>
    </div>

  {:else if step.type === 'grok'}
    <div class="space-y-1.5">
      <Label for="{uid}-grok-pattern">Grok pattern</Label>
      <Input
        id="{uid}-grok-pattern"
        disabled={readonly}
        type="text"
        placeholder={'%{IP:client_ip} %{WORD:method} %{URIPATH:path}'}
        value={step.pattern ?? ''}
        oninput={(e) => onUpdate({ ...step, pattern: (e.currentTarget as HTMLInputElement).value })}
        class="font-mono text-sm"
      />
    </div>
    <div class="space-y-1.5">
      <Label for="{uid}-grok-source">Source field <span class="text-muted-foreground text-xs">(optional, defaults to message)</span></Label>
      <Input
        id="{uid}-grok-source"
        disabled={readonly}
        type="text"
        placeholder="message"
        value={step.source ?? ''}
        oninput={(e) => onUpdate({ ...step, source: (e.currentTarget as HTMLInputElement).value || undefined })}
      />
    </div>

  {:else if step.type === 'geoip'}
    <div class="space-y-1.5">
      <Label for="{uid}-geoip-field">Source IP field</Label>
      <Input
        id="{uid}-geoip-field"
        disabled={readonly}
        type="text"
        placeholder="client_ip"
        value={step.field ?? ''}
        oninput={(e) => onUpdate({ ...step, field: (e.currentTarget as HTMLInputElement).value })}
      />
    </div>
    <div class="space-y-1.5">
      <Label for="{uid}-geoip-target">Target field</Label>
      <Input
        id="{uid}-geoip-target"
        disabled={readonly}
        type="text"
        placeholder="geo"
        value={step.target ?? ''}
        oninput={(e) => onUpdate({ ...step, target: (e.currentTarget as HTMLInputElement).value })}
      />
      <p class="text-xs text-muted-foreground">
        Also writes flat keys for dashboards: <span class="font-mono">{geoPrefix}_place</span> for the geo map,
        <span class="font-mono">{geoPrefix}_label</span> (for example "Rome, Italy") for Top-N and log tables.
      </p>
    </div>
    <div class="flex items-center gap-2">
      <Switch
        id="{uid}-geoip-short-names"
        disabled={readonly}
        checked={step.shortCountryNames === true}
        onCheckedChange={(v) => onUpdate({ ...step, shortCountryNames: v || undefined })}
      />
      <Label for="{uid}-geoip-short-names" class="text-sm">Short country names in labels (USA, UK, UAE)</Label>
    </div>
    <div class="space-y-3">
      <div class="flex items-center gap-2">
        <Switch
          id="{uid}-geoip-hit"
          disabled={readonly}
          checked={step.hit !== undefined}
          onCheckedChange={(v) => onUpdate({ ...step, hit: v ? {} : undefined })}
        />
        <Label for="{uid}-geoip-hit" class="text-sm">
          Location and target key (<span class="font-mono">{geoPrefix}_hit</span>)
        </Label>
      </div>
      {#if step.hit}
        <p class="text-xs text-muted-foreground">
          For example "New York, USA &rarr; host.domain.com - agent". Written only when the host field is present;
          a URL is reduced to its hostname.
        </p>
        <div class="grid grid-cols-2 gap-3">
          <div class="space-y-1.5">
            <Label for="{uid}-geoip-hit-host">Host field</Label>
            <Input
              id="{uid}-geoip-hit-host"
              disabled={readonly}
              type="text"
              placeholder="http_host"
              value={step.hit.hostField ?? ''}
              oninput={(e) => updateHit({ hostField: (e.currentTarget as HTMLInputElement).value })}
            />
          </div>
          <div class="space-y-1.5">
            <Label for="{uid}-geoip-hit-role">Role field <span class="text-muted-foreground text-xs">(optional)</span></Label>
            <Input
              id="{uid}-geoip-hit-role"
              disabled={readonly}
              type="text"
              placeholder="hit_class"
              value={step.hit.roleField ?? ''}
              oninput={(e) => updateHit({ roleField: (e.currentTarget as HTMLInputElement).value })}
            />
          </div>
        </div>
      {/if}
    </div>
  {/if}
</div>
