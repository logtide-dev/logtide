<!-- When a pipeline runs, and which one. Shown on every pipeline page. -->
<div class="space-y-1 text-sm text-muted-foreground">
  <p data-testid="pipeline-timing">
    Pipelines run on new logs before they are stored. Logs already stored are not changed.
  </p>
  <p data-testid="pipeline-precedence">
    A project pipeline runs instead of the organization-wide pipeline for that project. They are not chained. While a
    project pipeline is disabled, the organization-wide one runs.
  </p>
</div>
