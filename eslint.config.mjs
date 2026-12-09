import js from "@eslint/js";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";

export default tseslint.config(
	{ ignores: ["node_modules/**", "agent/**"] },
	js.configs.recommended,
	...tseslint.configs.recommended,
	prettier,
	{
		files: ["**/*.ts", "**/*.mjs"],
		languageOptions: {
			globals: {
				process: "readonly",
				console: "readonly",
				Buffer: "readonly",
				setTimeout: "readonly",
				clearTimeout: "readonly",
				setInterval: "readonly",
				clearInterval: "readonly",
				fetch: "readonly",
				AbortController: "readonly",
				URL: "readonly",
			},
		},
		rules: {
			"no-undef": "off",
			"no-console": "off",
			"prefer-const": "off",
			"no-irregular-whitespace": ["error", { skipTemplates: true }],
			"no-empty": ["error", { allowEmptyCatch: true }],
			"@typescript-eslint/no-explicit-any": "off",
			"@typescript-eslint/no-unused-vars": [
				"error",
				{ argsIgnorePattern: "^_", varsIgnorePattern: "^_|^turnDone$", caughtErrors: "none" },
			],
			"@typescript-eslint/no-empty-object-type": "off",
			"@typescript-eslint/no-require-imports": "off",
		},
	},
	{ files: ["extensions/ark-*.ts", "types/**/*.d.ts"], rules: { "@typescript-eslint/no-unused-vars": "off" } },
	// 结构护栏：一职责一模块。超过 450 行就是该拆了（pkg/AGENTS.md 的硬约定，现在由 lint 强制）。
	{
		files: ["extensions/**/*.ts"],
		rules: {
			"max-lines": ["error", { max: 450, skipBlankLines: true, skipComments: true }],
			"max-lines-per-function": ["warn", { max: 120, skipBlankLines: true, skipComments: true }],
			"max-params": ["warn", 6],
			complexity: ["warn", 25],
		},
	},
	// 例外：orchestrator 仍未拆完（prepare 族 / retry 族待抽离，见 docs/DEVLOG.md 的"已知债务"）。
	// 这里放宽而不是关掉——一旦超过 620 就说明又塞了新职责，必须停下来拆。
	{
		files: ["extensions/multi-agent/run/orchestrator.ts"],
		rules: { "max-lines": ["error", { max: 620, skipBlankLines: true, skipComments: true }] },
	},
	// 命名护栏：禁止无意义缩写/占位名（与任务书 §3 的命名约束同源，这里机器强制）
	{
		files: ["extensions/**/*.ts"],
		rules: {
			"id-denylist": [
				"error",
				"abc",
				"foo",
				"bar",
				"baz",
				"tmp2",
				"asdf",
				"xx",
				"yy",
				"zz",
				"doSth",
				"dummy",
				"stuff",
				"thing1",
				"thing2",
			],
		},
	},
	// 测试文件不卡行数/函数长度（用例表天然长）；保留命名与其它规则
	{ files: ["extensions/**/*.test.ts"], rules: { "max-lines": "off", "max-lines-per-function": "off" } },
);
