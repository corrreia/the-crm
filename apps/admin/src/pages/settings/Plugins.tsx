import {
  Badge,
  Banner,
  Button,
  InputArea,
  LayerCard,
  Select,
  Switch,
  Table,
  Tabs,
  Tooltip,
} from "@cloudflare/kumo";
import {
  ArrowClockwiseIcon,
  DownloadSimpleIcon,
  GearSixIcon,
  PuzzlePieceIcon,
  ShieldCheckIcon,
  TrashIcon,
  UploadSimpleIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter, useSearch } from "@tanstack/react-router";
import { useState } from "react";
import { ConfirmDialog, ModalFrame } from "../../components/Dialogs";
import {
  EmptyState,
  ErrorState,
  Page,
  PageHeader,
  SkeletonRows,
} from "../../components/Page";
import { useToast } from "../../components/toast";
import { ApiError, api } from "../../lib/api";
import { useApp } from "../../lib/app";
import { formatDateTime, relativeTime } from "../../lib/format";
import type { CatalogPlugin, Plugin, PluginEvent } from "../../lib/types";

type PluginsData = { installed: Plugin[]; available: CatalogPlugin[] };

function Capabilities({ list }: { list: string[] }) {
  if (!list.length)
    return <span className="text-xs text-kumo-subtle">No special access</span>;
  return (
    <div className="flex flex-wrap gap-1">
      {list.map((c) => (
        <Badge key={c} variant="outline">
          <code className="font-mono text-[11px]">{c}</code>
        </Badge>
      ))}
    </div>
  );
}

function PluginCard({ plugin }: { plugin: Plugin }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [removing, setRemoving] = useState(false);
  const [updating, setUpdating] = useState(false);
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["plugins"] });
    void queryClient.invalidateQueries({ queryKey: ["app"] });
  };
  const toggle = useMutation({
    mutationFn: (enable: boolean) =>
      api<Plugin>(
        `/api/plugins/${encodeURIComponent(plugin.id)}/${enable ? "enable" : "disable"}`,
        { method: "POST" },
      ),
    onSuccess: (p) => {
      toast.success(`${p.name} ${p.enabled ? "enabled" : "disabled"}`);
      refresh();
    },
    onError: (err) => toast.error(err),
  });

  return (
    <LayerCard className="flex flex-col gap-4 p-5">
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 items-start gap-3">
          <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-lg bg-kumo-recessed text-kumo-strong ring-1 ring-kumo-hairline">
            <PuzzlePieceIcon className="size-5" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-kumo-default">
                {plugin.name}
              </span>
              <span className="text-xs text-kumo-subtle">
                v{plugin.version}
              </span>
              {plugin.sandboxed ? (
                <Tooltip content="Runs in an isolated sandbox with only the access listed below.">
                  <Badge variant="secondary">
                    <ShieldCheckIcon className="mr-1 size-3" />
                    Sandboxed
                  </Badge>
                </Tooltip>
              ) : (
                <Badge variant="outline">Built in</Badge>
              )}
            </div>
            {plugin.description && (
              <p className="mt-1 text-sm text-kumo-subtle">
                {plugin.description}
              </p>
            )}
            {plugin.author && (
              <p className="mt-0.5 text-xs text-kumo-subtle">
                by {plugin.author}
              </p>
            )}
          </div>
        </div>
        <div className="shrink-0">
          <Switch
            aria-label={
              plugin.enabled
                ? `Disable ${plugin.name}`
                : `Enable ${plugin.name}`
            }
            checked={plugin.enabled}
            disabled={toggle.isPending}
            onCheckedChange={(c) => toggle.mutate(c)}
          />
        </div>
      </div>
      <Capabilities list={plugin.access} />
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-kumo-hairline pt-4">
        <span className="text-xs text-kumo-subtle">
          {[
            count(plugin.hooks.length, "hook"),
            count(plugin.routes.length, "route"),
            plugin.tools.length
              ? count(plugin.tools.length, "assistant tool")
              : null,
            plugin.panels.length ? count(plugin.panels.length, "panel") : null,
            plugin.actions.length
              ? count(plugin.actions.length, "action")
              : null,
            plugin.schema.collections.length
              ? count(plugin.schema.collections.length, "collection")
              : null,
            plugin.schema.fields.length
              ? count(plugin.schema.fields.length, "field")
              : null,
            `installed ${relativeTime(plugin.installedAt)}`,
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
        <div className="flex gap-2">
          {plugin.update && (
            <Button
              size="sm"
              variant="primary"
              onClick={() => setUpdating(true)}
            >
              {plugin.update.version === plugin.version
                ? "Review access"
                : `Update to v${plugin.update.version}`}
            </Button>
          )}
          {plugin.hasSettings && (
            <Button
              size="sm"
              variant="secondary"
              icon={GearSixIcon}
              onClick={() =>
                router.navigate({
                  href: `/settings/plugins/${encodeURIComponent(plugin.id)}`,
                })
              }
            >
              Settings
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            icon={TrashIcon}
            onClick={() => setRemoving(true)}
          >
            Uninstall
          </Button>
        </div>
      </div>
      {plugin.update && (
        <ConfirmDialog
          open={updating}
          onOpenChange={setUpdating}
          destructive={false}
          title={`Update ${plugin.name}?`}
          description={
            plugin.update.access.length
              ? "This version asks for more access than you gave it before."
              : "This version needs no more access than it has now."
          }
          confirmLabel={plugin.update.access.length ? "Allow and update" : "Update"}
          onConfirm={async () => {
            try {
              const p = await api<Plugin>("/api/plugins", {
                method: "POST",
                body: { id: plugin.id, accept: plugin.update?.access },
              });
              toast.success(`${p.name} updated to v${p.version}`);
              refresh();
            } catch (err) {
              toast.error(err);
              throw err;
            }
          }}
        >
          {plugin.update.access.length > 0 && (
            <div>
              <div className="mb-1.5 text-xs font-medium text-kumo-subtle">
                It will also be able to
              </div>
              <Capabilities list={plugin.update.access} />
            </div>
          )}
        </ConfirmDialog>
      )}
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title={`Uninstall ${plugin.name}?`}
        description={
          plugin.schema.collections.length || plugin.schema.fields.length
            ? "This removes the plugin with its settings and stored data. The collections and fields it added stay, with their entries, and become yours to keep or delete."
            : "This removes the plugin with its settings and stored data. Entries it created stay."
        }
        confirmLabel="Uninstall"
        onConfirm={async () => {
          try {
            await api(`/api/plugins/${encodeURIComponent(plugin.id)}`, {
              method: "DELETE",
            });
            toast.success(`${plugin.name} uninstalled`);
            refresh();
          } catch (err) {
            toast.error(err);
            throw err;
          }
        }}
      />
    </LayerCard>
  );
}

function Catalog({ data }: { data: PluginsData }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const installed = new Set(data.installed.map((p) => p.id));
  const available = data.available.filter((p) => !installed.has(p.id));
  const install = useMutation({
    mutationFn: (id: string) =>
      api<Plugin>("/api/plugins", { method: "POST", body: { id } }),
    onSuccess: (p) => {
      toast.success(`${p.name} installed`);
      void queryClient.invalidateQueries({ queryKey: ["plugins"] });
      void queryClient.invalidateQueries({ queryKey: ["app"] });
    },
    onError: (err) => toast.error(err),
  });
  if (!available.length)
    return (
      <EmptyState
        icon={<PuzzlePieceIcon size={28} />}
        title="Everything's installed"
        description="Every plugin in the catalog is already in this workspace."
      />
    );
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      {available.map((p) => (
        <LayerCard key={p.id} className="flex flex-col gap-4 p-5">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-kumo-default">
                  {p.name}
                </span>
                <span className="text-xs text-kumo-subtle">v{p.version}</span>
                {p.sandboxed && <Badge variant="secondary">Sandboxed</Badge>}
              </div>
              {p.description && (
                <p className="mt-1 text-sm text-kumo-subtle">{p.description}</p>
              )}
            </div>
            <Button
              size="sm"
              variant="primary"
              icon={DownloadSimpleIcon}
              loading={install.isPending && install.variables === p.id}
              onClick={() => install.mutate(p.id)}
            >
              Install
            </Button>
          </div>
          <div>
            <div className="mb-1.5 text-xs font-medium text-kumo-subtle">
              It will be able to
            </div>
            <Capabilities list={p.access} />
          </div>
        </LayerCard>
      ))}
    </div>
  );
}

function UploadDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [manifest, setManifest] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  // What the upload would reach that the installed version can't, once the server has said so.
  const [added, setAdded] = useState<string[]>([]);
  const upload = useMutation({
    mutationFn: () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(manifest);
      } catch {
        throw new Error("manifest.json isn't valid JSON.");
      }
      return api<Plugin>("/api/plugins", {
        method: "POST",
        body: { manifest: parsed, code, accept: added },
      });
    },
    onSuccess: (p) => {
      toast.success(`${p.name} installed`);
      void queryClient.invalidateQueries({ queryKey: ["plugins"] });
      void queryClient.invalidateQueries({ queryKey: ["app"] });
      onOpenChange(false);
      setManifest("");
      setCode("");
      setAdded([]);
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === "CAPABILITY_ESCALATION")
        setAdded((err.details?.added as string[] | undefined) ?? []);
      else setError(err.message);
    },
  });
  // Accepting is for exactly what was shown: another file asks again.
  const edit = (setter: (s: string) => void) => (s: string) => {
    setter(s);
    setAdded([]);
  };
  const readFile =
    (setter: (s: string) => void) =>
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (file) void file.text().then(setter);
    };
  return (
    <ModalFrame
      open={open}
      onOpenChange={onOpenChange}
      title="Upload a plugin"
      description="A sandboxed plugin built with crm-plugin build: its manifest.json and bundle."
      size="xl"
      onSubmit={() => {
        setError(null);
        upload.mutate();
      }}
      footer={
        <>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            loading={upload.isPending}
            disabled={!manifest.trim() || !code.trim()}
          >
            {added.length ? "Allow and update" : "Install"}
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div className="flex flex-col gap-2">
          <InputArea
            label="manifest.json"
            value={manifest}
            onValueChange={edit(setManifest)}
            minRows={8}
            maxRows={14}
            className="font-mono text-xs"
            spellCheck={false}
          />
          <input
            type="file"
            accept=".json,application/json"
            onChange={readFile(edit(setManifest))}
            className="text-xs text-kumo-subtle"
          />
        </div>
        <div className="flex flex-col gap-2">
          <InputArea
            label="Bundle (JavaScript)"
            value={code}
            onValueChange={edit(setCode)}
            minRows={8}
            maxRows={14}
            className="font-mono text-xs"
            spellCheck={false}
          />
          <input
            type="file"
            accept=".js,.mjs,text/javascript"
            onChange={readFile(edit(setCode))}
            className="text-xs text-kumo-subtle"
          />
        </div>
      </div>
      {added.length > 0 && (
        <Banner
          variant="alert"
          icon={<WarningIcon />}
          title="This version asks for more access than the installed one"
          description={<Capabilities list={added} />}
        />
      )}
      {error && (
        <Banner variant="error" icon={<WarningIcon />} description={error} />
      )}
    </ModalFrame>
  );
}

const STATUS_VARIANT: Record<
  PluginEvent["status"],
  "secondary" | "outline" | "destructive"
> = { pending: "outline", done: "secondary", failed: "destructive" };

function Deliveries({ plugins }: { plugins: Plugin[] }) {
  const app = useApp();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [status, setStatus] = useState("all");
  const events = useQuery({
    queryKey: ["events", status],
    queryFn: () =>
      api<{ items: PluginEvent[] }>("/api/events", {
        query: { status: status === "all" ? undefined : status },
      }),
  });
  const retry = useMutation({
    mutationFn: (e: PluginEvent) =>
      api(
        `/api/events/${encodeURIComponent(e.pluginId)}/${encodeURIComponent(e.eventId)}/retry`,
        { method: "POST" },
      ),
    onSuccess: () => {
      toast.success("Queued for another try");
      void queryClient.invalidateQueries({ queryKey: ["events"] });
    },
    onError: (err) => toast.error(err),
  });
  const names = new Map(plugins.map((p) => [p.id, p.name]));

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-kumo-subtle">
          Hook deliveries that run after a save. Failed ones are retried
          automatically, or now from here.
        </p>
        <div className="w-40">
          <Select
            aria-label="Status"
            value={status}
            onValueChange={(v) => v && setStatus(String(v))}
            items={[
              { value: "all", label: "All statuses" },
              { value: "failed", label: "Failed" },
              { value: "pending", label: "Pending" },
              { value: "done", label: "Delivered" },
            ]}
          />
        </div>
      </div>
      <LayerCard className="overflow-hidden p-0">
        {events.error ? (
          <div className="p-4">
            <ErrorState error={events.error} onRetry={() => events.refetch()} />
          </div>
        ) : !events.data ? (
          <SkeletonRows rows={4} />
        ) : events.data.items.length === 0 ? (
          <EmptyState
            icon={<ArrowClockwiseIcon size={28} />}
            title="No deliveries"
            description="Nothing has run yet with this status."
          />
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <Table.Header>
                <Table.Row>
                  <Table.Head>Event</Table.Head>
                  <Table.Head>Plugin</Table.Head>
                  <Table.Head>Status</Table.Head>
                  <Table.Head>Attempts</Table.Head>
                  <Table.Head>When</Table.Head>
                  <Table.Head className="w-24" />
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {events.data.items.map((e) => (
                  <Table.Row key={`${e.pluginId}/${e.eventId}`}>
                    <Table.Cell>
                      <code className="font-mono text-xs">{e.event}</code>
                      {e.lastError && (
                        <div
                          className="mt-0.5 max-w-md truncate text-xs text-kumo-danger"
                          title={e.lastError}
                        >
                          {e.lastError}
                        </div>
                      )}
                    </Table.Cell>
                    <Table.Cell>
                      {names.get(e.pluginId) ?? e.pluginId}
                    </Table.Cell>
                    <Table.Cell>
                      <Badge variant={STATUS_VARIANT[e.status] ?? "outline"}>
                        {e.status === "done" ? "delivered" : e.status}
                      </Badge>
                    </Table.Cell>
                    <Table.Cell className="tabular">{e.attempts}</Table.Cell>
                    <Table.Cell
                      className="text-kumo-subtle"
                      title={formatDateTime(e.createdAt, app.settings)}
                    >
                      {relativeTime(e.createdAt)}
                    </Table.Cell>
                    <Table.Cell className="text-right">
                      {e.status === "failed" && (
                        <Button
                          size="sm"
                          variant="secondary"
                          loading={
                            retry.isPending &&
                            retry.variables?.eventId === e.eventId
                          }
                          onClick={() => retry.mutate(e)}
                        >
                          Retry
                        </Button>
                      )}
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table>
          </div>
        )}
      </LayerCard>
    </div>
  );
}

export function PluginsSettings() {
  const router = useRouter();
  const search = useSearch({ strict: false }) as { tab?: unknown };
  const tab =
    search.tab === "catalog" || search.tab === "deliveries"
      ? search.tab
      : "installed";
  const [uploading, setUploading] = useState(false);
  const plugins = useQuery({
    queryKey: ["plugins"],
    queryFn: () => api<PluginsData>("/api/plugins"),
  });

  return (
    <Page width="base">
      <PageHeader
        title="Plugins"
        description="Plugins react to changes, add pages and widgets, and connect the-crm to other tools."
        actions={
          <Button
            variant="secondary"
            icon={UploadSimpleIcon}
            onClick={() => setUploading(true)}
          >
            Upload
          </Button>
        }
      />
      <Tabs
        variant="underline"
        value={tab}
        onValueChange={(v) =>
          router.navigate({
            href:
              v === "installed"
                ? "/settings/plugins"
                : `/settings/plugins?tab=${v}`,
            replace: true,
          })
        }
        tabs={[
          {
            value: "installed",
            label: `Installed${plugins.data ? ` (${plugins.data.installed.length})` : ""}`,
          },
          { value: "catalog", label: "Catalog" },
          { value: "deliveries", label: "Deliveries" },
        ]}
      />
      {plugins.error ? (
        <ErrorState error={plugins.error} onRetry={() => plugins.refetch()} />
      ) : !plugins.data ? (
        <SkeletonRows />
      ) : tab === "installed" ? (
        plugins.data.installed.length === 0 ? (
          <EmptyState
            icon={<PuzzlePieceIcon size={28} />}
            title="No plugins installed"
            description="Add one from the catalog."
          />
        ) : (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {plugins.data.installed.map((p) => (
              <PluginCard key={p.id} plugin={p} />
            ))}
          </div>
        )
      ) : tab === "catalog" ? (
        <Catalog data={plugins.data} />
      ) : (
        <Deliveries plugins={plugins.data.installed} />
      )}
      <UploadDialog open={uploading} onOpenChange={setUploading} />
    </Page>
  );
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}
