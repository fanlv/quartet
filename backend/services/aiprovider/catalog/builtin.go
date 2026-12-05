package catalog

import (
	"fmt"
	"strings"

	aiproviderinstall "github.com/fanlv/quartet/backend/services/aiprovider/install"
	"github.com/fanlv/quartet/backend/types/consts"
	"github.com/fanlv/quartet/backend/types/model"
)

type IdentifierKind string

const (
	IdentifierKindBin        IdentifierKind = "bin"
	IdentifierKindEnvKey     IdentifierKind = "env_key"
	IdentifierKindACPCommand IdentifierKind = "acp_command"
)

type HistoricalIdentifier struct {
	Kind  IdentifierKind
	Value string
}

// BuiltinAIProvider is one built-in catalog entry. ACPProgram and
// ACPArgs are authoritative; Command remains the current legacy serialization
// consumed by runtime paths that have not moved to structured argv yet.
type BuiltinAIProvider struct {
	AIProviderID          string
	Bin                   string
	ACPProgram            string
	ACPArgs               []string
	Command               string
	EnvKey                string
	CLIExecutableEnv      string
	HistoricalIdentifiers []HistoricalIdentifier
	DisplayName           string
	IconURL               string
	SupportsHeadlessPrint bool
	Deprecated            bool
	Install               aiproviderinstall.InstallSpec
}

func (a BuiltinAIProvider) RuntimeDefinition() model.AIProviderRuntimeDefinition {
	return model.AIProviderRuntimeDefinition{
		Bin:        a.Bin,
		ACPProgram: a.ACPProgram,
		ACPArgs:    append([]string{}, a.ACPArgs...),
	}
}

// MigrationIdentifiers returns identifiers in deterministic migration
// priority: AIProviderID, current Bin, stable env key, current ACP command, then the
// explicitly ordered historical identifiers.
func (a BuiltinAIProvider) MigrationIdentifiers() []string {
	values := []string{a.AIProviderID, a.Bin, a.EnvKey, a.Command}
	for _, identifier := range a.HistoricalIdentifiers {
		values = append(values, identifier.Value)
	}
	return uniqueNonEmpty(values)
}

// codebuddyIconURL tracks the product icon published by the official CodeBuddy website.
const codebuddyIconURL = "https://www.codebuddy.cn/assets/logo.svg"

const (
	opencodeNPMPackage   = "@opencode/cli"
	opencodeV1NPMPackage = "opencode-ai"
)

const grokIconURL = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIzNSIgaGVpZ2h0PSIzMyIgdmlld0JveD0iMCAwIDM1IDMzIiBmaWxsPSJub25lIj48cGF0aCBkPSJNMTMuMjM3MSAyMS4wNDA3TDI0LjMxODYgMTIuODUwNkMyNC44NjE5IDEyLjQ0OTEgMjUuNjM4NCAxMi42MDU3IDI1Ljg5NzMgMTMuMjI5NEMyNy4yNTk3IDE2LjUxODUgMjYuNjUxIDIwLjQ3MTIgMjMuOTQwMyAyMy4xODUxQzIxLjIyOTcgMjUuODk4OSAxNy40NTgxIDI2LjQ5NDEgMTQuMDEwOCAyNS4xMzg2TDEwLjI0NDkgMjYuODg0M0MxNS42NDYzIDMwLjU4MDYgMjIuMjA1MyAyOS42NjY1IDI2LjMwNCAyNS41NjAxQzI5LjU1NTEgMjIuMzA1MSAzMC41NjIgMTcuODY4MyAyOS42MjA1IDEzLjg2NzNMMjkuNjI5IDEzLjg3NThDMjguMjYzNyA3Ljk5ODA5IDI5Ljk2NDcgNS42NDg3MSAzMy40NDkgMC44NDQ1NzZDMzMuNTMxNCAwLjczMDY2NyAzMy42MTM5IDAuNjE2NzU3IDMzLjY5NjQgMC41TDI5LjExMTMgNS4wOTA1NVY1LjA3NjMxTDEzLjIzNDMgMjEuMDQzNiIgZmlsbD0iIzAwMDAwMCIvPjxwYXRoIGQ9Ik0xMC45NTAzIDIzLjAzMTNDNy4wNzM0MyAxOS4zMjM1IDcuNzQxODUgMTMuNTg1MyAxMS4wNDk4IDEwLjI3NjNDMTMuNDk1OSA3LjgyNzIyIDE3LjUwMzYgNi44Mjc2NyAyMS4wMDIxIDguMjk3MUwyNC43NTk1IDYuNTU5OThDMjQuMDgyNiA2LjA3MDE3IDIzLjIxNSA1LjU0MzM0IDIyLjIxOTUgNS4xNzMxM0MxNy43MTk4IDMuMzE5MjYgMTIuMzMyNiA0LjI0MTkyIDguNjc0NzkgNy45MDEyNkM1LjE1NjM1IDExLjQyMzkgNC4wNDk5IDE2Ljg0MDMgNS45NDk5MiAyMS40NjIyQzcuMzY5MjQgMjQuOTE2NSA1LjA0MjU3IDI3LjM1OTggMi42OTg4NCAyOS44MjZDMS44NjgyOSAzMC43MDAyIDEuMDM0OSAzMS41NzQ1IDAuMzYzNjQgMzIuNUwxMC45NDc0IDIzLjAzNDEiIGZpbGw9IiMwMDAwMDAiLz48L3N2Zz4K"

// builtinAIProviders defines the AI Providers currently supported by the built-in catalog.
var builtinAIProviders = []BuiltinAIProvider{
	{
		AIProviderID: "traex", Bin: "traex", ACPProgram: "traex", ACPArgs: []string{"acp", "serve"}, Command: "traex acp serve", EnvKey: "traex",
		DisplayName: "TraeCLI", IconURL: "https://avatars.githubusercontent.com/u/192691831", SupportsHeadlessPrint: false,
		Install: aiproviderinstall.InstallSpec{
			Method: aiproviderinstall.InstallMethodScript,
			InstallSteps: unixAndWindows(
				aiproviderinstall.UnixScriptStep("https://trae.cn/trae-cli/install_v2.sh", "sh"),
				aiproviderinstall.PowerShellScriptStep("https://trae.cn/trae-cli/install_v2.ps1"),
			),
			UpgradeSteps: allPlatforms(aiproviderinstall.CommandStep("traex", "update", "--channel", "stable")),
			UninstallSteps: aiproviderinstall.PlatformSteps{
				Darwin: []aiproviderinstall.InstallStep{aiproviderinstall.RemovePathsStep(
					".local/bin/traex", ".local/bin/traecli", ".local/share/traex",
				)},
				Linux: []aiproviderinstall.InstallStep{aiproviderinstall.RemovePathsStep(
					".local/bin/traex", ".local/bin/traecli", ".local/share/traex",
				)},
				Windows: []aiproviderinstall.InstallStep{aiproviderinstall.RemovePathsStep(
					".traex/packages/standalone", "AppData/Local/Programs/TraeX/bin",
				)},
			},
			Instructions: "卸载只移除 TraeCLI 程序文件；~/.trae 下的配置、插件和会话会保留。",
		},
	},
	{
		AIProviderID: "grok", Bin: "grok", ACPProgram: "grok", ACPArgs: []string{"--no-auto-update", "agent", "stdio"}, Command: "grok --no-auto-update agent stdio", EnvKey: "grok",
		DisplayName: "Grok", IconURL: grokIconURL, SupportsHeadlessPrint: true,
		Install: aiproviderinstall.InstallSpec{
			Method: aiproviderinstall.InstallMethodScript,
			InstallSteps: unixAndWindows(
				aiproviderinstall.UnixScriptStep("https://x.ai/cli/install.sh", "bash"),
				aiproviderinstall.PowerShellScriptStep("https://x.ai/cli/install.ps1"),
			),
			UpgradeSteps: allPlatforms(aiproviderinstall.CommandStep("grok", "update")),
			UninstallSteps: allPlatforms(aiproviderinstall.RemovePathsStep(
				".grok/bin", ".grok/downloads",
			)),
			VersionURL: "https://storage.googleapis.com/grok-build-public-artifacts/cli/stable",
		},
	},
	{
		AIProviderID: "openclaw", Bin: "openclaw", ACPProgram: "openclaw", ACPArgs: []string{"acp"}, Command: "openclaw acp", EnvKey: "openclaw",
		DisplayName: "OpenClaw", IconURL: "🦞", SupportsHeadlessPrint: false,
		Install: npmInstallSpec("openclaw"),
	},
	{
		AIProviderID: "claude", Bin: "claude", ACPProgram: "claude-agent-acp", Command: "claude-agent-acp", EnvKey: "claude", CLIExecutableEnv: consts.EnvKeyClaudeCodeExecutable,
		HistoricalIdentifiers: []HistoricalIdentifier{
			{Kind: IdentifierKindACPCommand, Value: "npx @agentclientprotocol/claude-agent-acp"},
		},
		DisplayName: "Claude", IconURL: "https://avatars.githubusercontent.com/u/81847", SupportsHeadlessPrint: true,
		Install: npmInstallSpecWithUpgrade(
			"claude", "claude-agent-acp",
			allPlatforms(
				aiproviderinstall.CommandStep("claude", "update"),
				aiproviderinstall.NPMStep("@agentclientprotocol/claude-agent-acp"),
			),
			"@anthropic-ai/claude-code", "@agentclientprotocol/claude-agent-acp",
		),
	},
	{
		AIProviderID: "agy", Bin: "agy", ACPProgram: aiproviderinstall.AntigravityACPProgram, Command: aiproviderinstall.AntigravityACPProgram, EnvKey: "agy",
		HistoricalIdentifiers: []HistoricalIdentifier{
			{Kind: IdentifierKindACPCommand, Value: "antigravity-acp"},
		},
		DisplayName: "Antigravity", IconURL: "https://avatars.githubusercontent.com/u/242056456", SupportsHeadlessPrint: false,
		Install: aiproviderinstall.InstallSpec{
			Method: aiproviderinstall.InstallMethodScript,
			InstallSteps: aiproviderinstall.PlatformSteps{
				Darwin: []aiproviderinstall.InstallStep{
					aiproviderinstall.UnixScriptStep("https://antigravity.google/cli/install.sh", "bash").WhenMissing("agy"),
					aiproviderinstall.OfficialAntigravityACPStep().WhenMissing(aiproviderinstall.AntigravityACPProgram),
				},
				Linux: []aiproviderinstall.InstallStep{
					aiproviderinstall.UnixScriptStep("https://antigravity.google/cli/install.sh", "bash").WhenMissing("agy"),
					aiproviderinstall.OfficialAntigravityACPStep().WhenMissing(aiproviderinstall.AntigravityACPProgram),
				},
				Windows: []aiproviderinstall.InstallStep{
					aiproviderinstall.PowerShellScriptStep("https://antigravity.google/cli/install.ps1").WhenMissing("agy"),
					aiproviderinstall.OfficialAntigravityACPStep().WhenMissing(aiproviderinstall.AntigravityACPProgram),
				},
			},
			UpgradeSteps: aiproviderinstall.PlatformSteps{
				Shared: []aiproviderinstall.InstallStep{
					aiproviderinstall.CommandStep("agy", "update"),
					aiproviderinstall.OfficialAntigravityACPStep(),
				},
			},
			UninstallSteps: aiproviderinstall.PlatformSteps{
				Darwin: []aiproviderinstall.InstallStep{
					aiproviderinstall.OptionalNPMUninstallStep("antigravity-acp"),
					aiproviderinstall.RemovePathsStep(aiproviderinstall.AntigravityUninstallPaths(aiproviderinstall.PlatformDarwin)...),
				},
				Linux: []aiproviderinstall.InstallStep{
					aiproviderinstall.OptionalNPMUninstallStep("antigravity-acp"),
					aiproviderinstall.RemovePathsStep(aiproviderinstall.AntigravityUninstallPaths(aiproviderinstall.PlatformLinux)...),
				},
				Windows: []aiproviderinstall.InstallStep{
					aiproviderinstall.OptionalNPMUninstallStep("antigravity-acp"),
					aiproviderinstall.RemovePathsStep(aiproviderinstall.AntigravityUninstallPaths(aiproviderinstall.PlatformWindows)...),
				},
			},
			ACPRegistryID: aiproviderinstall.AntigravityACPRegistryID,
			Instructions:  "安装 agy 命令行，并从 ACP Registry 下载 Google 官方 ACP server。卸载会移除这两份程序，并清掉已安装的第三方 antigravity-acp；登录凭据保留。官方 server 使用自己的 Google 登录，不沿用 agy 命令行的登录。",
		},
	},
	{
		AIProviderID: "cursor-agent", Bin: "cursor-agent", ACPProgram: "cursor-agent", ACPArgs: []string{"acp"}, Command: "cursor-agent acp", EnvKey: "cursor-agent",
		DisplayName: "Cursor", IconURL: "https://avatars.githubusercontent.com/u/126759922", SupportsHeadlessPrint: true,
		Install: aiproviderinstall.InstallSpec{
			Method: aiproviderinstall.InstallMethodScript,
			InstallSteps: unixAndWindows(
				aiproviderinstall.UnixScriptStep("https://cursor.com/install", "bash"),
				aiproviderinstall.PowerShellScriptStep("https://cursor.com/install?win32=true"),
			),
			UpgradeSteps: allPlatforms(aiproviderinstall.CommandStep("cursor-agent", "update")),
			UninstallSteps: aiproviderinstall.PlatformSteps{
				Darwin: []aiproviderinstall.InstallStep{aiproviderinstall.RemovePathsStep(
					".local/bin/agent", ".local/bin/cursor-agent", ".local/share/cursor-agent",
				)},
				Linux: []aiproviderinstall.InstallStep{aiproviderinstall.RemovePathsStep(
					".local/bin/agent", ".local/bin/cursor-agent", ".local/share/cursor-agent",
				)},
				Windows: []aiproviderinstall.InstallStep{aiproviderinstall.RemovePathsStep("AppData/Local/cursor-agent")},
			},
			Instructions: "卸载只移除 Cursor AI 提供商程序文件；~/.cursor 下的凭据、会话和设置会保留。",
		},
	},
	{
		AIProviderID: "copilot", Bin: "copilot", ACPProgram: "copilot", ACPArgs: []string{"--acp", "--stdio"}, Command: "copilot --acp --stdio", EnvKey: "copilot",
		DisplayName: "Copilot", IconURL: "🧑‍✈️", SupportsHeadlessPrint: false,
		Install: npmInstallSpec("@github/copilot"),
	},
	{
		AIProviderID: "droid", Bin: "droid", ACPProgram: "droid", ACPArgs: []string{"exec", "--output-format", "acp"}, Command: "droid exec --output-format acp", EnvKey: "droid",
		DisplayName: "Droid", IconURL: "https://avatars.githubusercontent.com/u/131064358", SupportsHeadlessPrint: false,
		Install: npmOrNativeInstallSpec([]string{".local/bin/droid", "bin/droid.exe"}, "droid"),
	},
	{
		AIProviderID: "kimi", Bin: "kimi", ACPProgram: "kimi", ACPArgs: []string{"acp"}, Command: "kimi acp", EnvKey: "kimi",
		DisplayName: "Kimi", IconURL: "https://avatars.githubusercontent.com/u/129152888", SupportsHeadlessPrint: true,
		Install: aiproviderinstall.InstallSpec{
			Method: aiproviderinstall.InstallMethodScript,
			InstallSteps: unixAndWindows(
				aiproviderinstall.UnixScriptStep("https://code.kimi.com/kimi-code/install.sh", "bash"),
				aiproviderinstall.PowerShellScriptStep("https://code.kimi.com/kimi-code/install.ps1"),
			),
			UpgradeSteps: unixAndWindows(
				aiproviderinstall.UnixScriptStep("https://code.kimi.com/kimi-code/install.sh", "bash"),
				aiproviderinstall.PowerShellScriptStep("https://code.kimi.com/kimi-code/install.ps1"),
			),
			UninstallSteps: aiproviderinstall.NPMOrNativeUninstallFlow(
				[]string{"@moonshot-ai/kimi-code"}, ".kimi-code/bin",
			),
			VersionPackage: "@moonshot-ai/kimi-code",
			Instructions:   "卸载只移除 ~/.kimi-code/bin 中的程序文件；配置、凭据和会话会保留。",
		},
	},
	{
		AIProviderID: "codex", Bin: "codex", ACPProgram: "codex-acp", Command: "codex-acp", EnvKey: "codex", CLIExecutableEnv: consts.EnvKeyCodexPath,
		HistoricalIdentifiers: []HistoricalIdentifier{
			{Kind: IdentifierKindACPCommand, Value: "npx @agentclientprotocol/codex-acp"},
			{Kind: IdentifierKindACPCommand, Value: "npx @zed-industries/codex-acp"},
		},
		DisplayName: "Codex", IconURL: "https://avatars.githubusercontent.com/u/14957082", SupportsHeadlessPrint: true,
		Install: npmInstallSpecWithUpgrade(
			"codex", "codex-acp",
			allPlatforms(
				aiproviderinstall.CommandStep("codex", "update"),
				aiproviderinstall.NPMStep("@agentclientprotocol/codex-acp"),
			),
			"@openai/codex", "@agentclientprotocol/codex-acp",
		),
	},
	{
		AIProviderID: "codebuddy", Bin: "codebuddy", ACPProgram: "codebuddy", ACPArgs: []string{"--acp"}, Command: "codebuddy --acp", EnvKey: "codebuddy",
		DisplayName: "CodeBuddy", IconURL: codebuddyIconURL, SupportsHeadlessPrint: true,
		Install: aiproviderinstall.InstallSpec{
			Method:       aiproviderinstall.InstallMethodNPM,
			InstallSteps: aiproviderinstall.NPMInstallFlow("@tencent-ai/codebuddy-code"),
			// `codebuddy update` reads an npm global install under Homebrew's node
			// prefix as a Homebrew install and then reports "up to date" without
			// upgrading. npm installs upgrade through the npm registry instead,
			// matching the version they are compared against; only native installs
			// use `codebuddy update`, which follows the publisher's release endpoint.
			NativeUpgradeSteps: allPlatforms(aiproviderinstall.CommandStep("codebuddy", "update")),
			UninstallSteps: aiproviderinstall.NPMOrNativeUninstallFlow(
				[]string{"@tencent-ai/codebuddy-code"},
				".local/bin/codebuddy", ".local/share/codebuddy",
				"AppData/Local/codebuddy/bin",
			),
			VersionPackage:   "@tencent-ai/codebuddy-code",
			NativeVersionURL: "https://acc-1258344699.cos.accelerate.myqcloud.com/@tencent-ai/codebuddy-code/releases/latest",
			NativeInstallDirs: []string{
				".local/share/codebuddy",
				".local/bin/codebuddy",
				"AppData/Local/codebuddy",
			},
			Instructions: "卸载只移除 CodeBuddy 程序文件；~/.codebuddy 下的配置、凭据和会话会保留。",
		},
	},
	{
		AIProviderID: "kiro-cli", Bin: "kiro-cli", ACPProgram: "kiro-cli", ACPArgs: []string{"acp"}, Command: "kiro-cli acp", EnvKey: "kiro-cli",
		DisplayName: "Kiro", IconURL: "https://avatars.githubusercontent.com/u/207925904", SupportsHeadlessPrint: false,
		Install: aiproviderinstall.InstallSpec{
			Method: aiproviderinstall.InstallMethodScript,
			InstallSteps: unixAndWindows(
				aiproviderinstall.UnixScriptStep("https://cli.kiro.dev/install", "bash"),
				aiproviderinstall.PowerShellScriptStep("https://cli.kiro.dev/install.ps1"),
			),
			UpgradeSteps: allPlatforms(aiproviderinstall.CommandStep("kiro-cli", "update", "--non-interactive")),
			UninstallSteps: aiproviderinstall.PlatformSteps{
				Darwin:  []aiproviderinstall.InstallStep{aiproviderinstall.CommandStep("rm", "-rf", "/Applications/Kiro CLI.app")},
				Linux:   []aiproviderinstall.InstallStep{aiproviderinstall.RemovePathsStep(".local/bin/kiro-cli", ".local/bin/kiro-cli-chat")},
				Windows: []aiproviderinstall.InstallStep{aiproviderinstall.PowerShellStep(kiroWindowsUninstallCommand)},
			},
			Instructions: "卸载只移除 Kiro CLI 应用；~/.kiro 下的设置和会话会保留。",
		},
	},
	{
		AIProviderID: "opencode", Bin: "opencode", ACPProgram: "opencode", ACPArgs: []string{"acp"}, Command: "opencode acp", EnvKey: "opencode",
		HistoricalIdentifiers: []HistoricalIdentifier{
			{Kind: IdentifierKindACPCommand, Value: "npx -y opencode-ai acp"},
		},
		DisplayName: "OpenCode", IconURL: "https://avatars.githubusercontent.com/in/1549082", SupportsHeadlessPrint: true,
		Install: aiproviderinstall.InstallSpec{
			Method:                aiproviderinstall.InstallMethodNPM,
			InstallSteps:          aiproviderinstall.NPMInstallFlow(opencodeNPMPackage),
			UpgradeSteps:          allPlatforms(aiproviderinstall.CommandStep("opencode", "upgrade")),
			UninstallSteps:        aiproviderinstall.NPMOrNativeUninstallFlow([]string{opencodeNPMPackage, opencodeV1NPMPackage}, ".opencode/bin"),
			VersionPackage:        opencodeNPMPackage,
			VersionPackageByMajor: map[int64]string{1: opencodeV1NPMPackage},
		},
	},
	{
		AIProviderID: "kilocode", Bin: "kilocode", ACPProgram: "kilocode", ACPArgs: []string{"acp"}, Command: "kilocode acp", EnvKey: "kilocode",
		HistoricalIdentifiers: []HistoricalIdentifier{
			{Kind: IdentifierKindACPCommand, Value: "npx -y @kilocode/cli acp"},
		},
		DisplayName: "KiloCode", IconURL: "https://avatars.githubusercontent.com/u/201822503", SupportsHeadlessPrint: false,
		Install: npmInstallSpec("@kilocode/cli"),
	},
	{
		AIProviderID: "qoderclicn", Bin: "qoderclicn", ACPProgram: "qoderclicn", ACPArgs: []string{"--acp"}, Command: "qoderclicn --acp", EnvKey: "qoderclicn",
		HistoricalIdentifiers: []HistoricalIdentifier{
			{Kind: IdentifierKindBin, Value: "qwen"},
			{Kind: IdentifierKindEnvKey, Value: "qwen"},
			{Kind: IdentifierKindACPCommand, Value: "qwen --acp"},
		},
		DisplayName: "QCode", IconURL: "https://avatars.githubusercontent.com/u/141221163", SupportsHeadlessPrint: true,
		Install: aiproviderinstall.InstallSpec{
			Method:       aiproviderinstall.InstallMethodNPM,
			InstallSteps: aiproviderinstall.NPMInstallFlow("@qodercn-ai/qoderclicn"),
			UpgradeSteps: allPlatforms(aiproviderinstall.CommandStep("qoderclicn", "update")),
			UninstallSteps: aiproviderinstall.NPMOrNativeUninstallFlow(
				[]string{"@qodercn-ai/qoderclicn"},
				".local/bin/qoderclicn", ".local/bin/qoderclicn.exe",
				".qoder-cn/bin", ".qoder-cn/entry/qoder-cn", ".qoder-cn/entry/qodercn",
			),
			VersionPackage: "@qodercn-ai/qoderclicn",
		},
	},
}

// The Windows installer registers an MSI entry. Resolve the product code from
// the registry instead of pinning a release-specific GUID.
const kiroWindowsUninstallCommand = `$apps = @(Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -eq 'Kiro CLI' }); if ($apps.Count -eq 0) { throw 'Kiro CLI MSI registration not found' }; foreach ($app in $apps) { $productCode = Split-Path $app.PSPath -Leaf; $process = Start-Process msiexec.exe -ArgumentList @('/x', $productCode, '/quiet', '/norestart') -Wait -PassThru -NoNewWindow; if ($process.ExitCode -ne 0) { throw "msiexec failed for Kiro CLI product $productCode with exit code $($process.ExitCode)" } }`

func allPlatforms(steps ...aiproviderinstall.InstallStep) aiproviderinstall.PlatformSteps {
	return aiproviderinstall.PlatformSteps{Shared: steps}
}

func unixAndWindows(unixStep, windowsStep aiproviderinstall.InstallStep) aiproviderinstall.PlatformSteps {
	return aiproviderinstall.PlatformSteps{
		Darwin:  []aiproviderinstall.InstallStep{unixStep},
		Linux:   []aiproviderinstall.InstallStep{unixStep},
		Windows: []aiproviderinstall.InstallStep{windowsStep},
	}
}

func npmInstallSpec(packages ...string) aiproviderinstall.InstallSpec {
	return aiproviderinstall.InstallSpec{
		Method:         aiproviderinstall.InstallMethodNPM,
		InstallSteps:   aiproviderinstall.NPMInstallFlow(packages...),
		UninstallSteps: aiproviderinstall.NPMUninstallFlow(packages...),
	}
}

func npmInstallSpecWithUpgrade(bin, acpProgram string, upgradeSteps aiproviderinstall.PlatformSteps, cliPackage, acpPackage string) aiproviderinstall.InstallSpec {
	spec := npmInstallSpec(cliPackage, acpPackage)
	spec.InstallSteps = allPlatforms(
		aiproviderinstall.NPMStep(cliPackage).WhenMissing(bin),
		aiproviderinstall.NPMStep(acpPackage).WhenMissing(acpProgram),
	)
	spec.UpgradeSteps = upgradeSteps
	return spec
}

func npmOrNativeInstallSpec(nativePaths []string, packages ...string) aiproviderinstall.InstallSpec {
	spec := npmInstallSpec(packages...)
	spec.UninstallSteps = aiproviderinstall.NPMOrNativeUninstallFlow(packages, nativePaths...)
	return spec
}

func ValidateBuiltins() error {
	owners := make(map[string]string)
	for index, aiProvider := range builtinAIProviders {
		if strings.TrimSpace(aiProvider.AIProviderID) == "" ||
			strings.TrimSpace(aiProvider.Bin) == "" ||
			strings.TrimSpace(aiProvider.ACPProgram) == "" ||
			strings.TrimSpace(aiProvider.Command) == "" ||
			strings.TrimSpace(aiProvider.EnvKey) == "" ||
			strings.TrimSpace(aiProvider.DisplayName) == "" {
			return fmt.Errorf("invalid built-in AI Provider catalog entry at index %d: %+v", index, aiProvider)
		}
		if err := aiProvider.Install.Validate(aiProvider.AIProviderID); err != nil {
			return err
		}
		rendered := strings.Join(append([]string{aiProvider.ACPProgram}, aiProvider.ACPArgs...), " ")
		if rendered != aiProvider.Command {
			return fmt.Errorf(
				"built-in AI Provider %q structured ACP definition does not match current command: structured=%q command=%q",
				aiProvider.AIProviderID,
				rendered,
				aiProvider.Command,
			)
		}
		for _, identifier := range aiProvider.MigrationIdentifiers() {
			if owner, exists := owners[identifier]; exists && owner != aiProvider.AIProviderID {
				return fmt.Errorf(
					"built-in AI Provider migration identifier %q is declared by both %q and %q",
					identifier,
					owner,
					aiProvider.AIProviderID,
				)
			}
			owners[identifier] = aiProvider.AIProviderID
		}
	}
	return nil
}

func FindBuiltinByID(aiProviderID string) (BuiltinAIProvider, bool) {
	for _, aiProvider := range builtinAIProviders {
		if aiProvider.AIProviderID == aiProviderID {
			return cloneBuiltin(aiProvider), true
		}
	}
	return BuiltinAIProvider{}, false
}

func ResolveBuiltin(identifier string) (BuiltinAIProvider, bool) {
	for _, aiProvider := range builtinAIProviders {
		for _, candidate := range aiProvider.MigrationIdentifiers() {
			if identifier == candidate {
				return cloneBuiltin(aiProvider), true
			}
		}
	}
	return BuiltinAIProvider{}, false
}

func BuiltinSnapshot() []BuiltinAIProvider {
	out := make([]BuiltinAIProvider, len(builtinAIProviders))
	for index, aiProvider := range builtinAIProviders {
		out[index] = cloneBuiltin(aiProvider)
	}
	return out
}

func cloneBuiltin(aiProvider BuiltinAIProvider) BuiltinAIProvider {
	aiProvider.ACPArgs = append([]string{}, aiProvider.ACPArgs...)
	aiProvider.HistoricalIdentifiers = append([]HistoricalIdentifier(nil), aiProvider.HistoricalIdentifiers...)
	aiProvider.Install = aiProvider.Install.Clone()
	return aiProvider
}

func uniqueNonEmpty(values []string) []string {
	seen := make(map[string]bool, len(values))
	result := make([]string, 0, len(values))
	for _, value := range values {
		if value == "" || seen[value] {
			continue
		}
		seen[value] = true
		result = append(result, value)
	}
	return result
}
