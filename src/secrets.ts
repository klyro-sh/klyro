/** Text that looks like a GitHub token, a Linear API key or a private key. */
export const SECRET_PATTERNS = ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "lin_api_", "PRIVATE KEY-----"] as const;

/** The variables the GitHub CLI reads a token from. No session and no helper inherits one. */
export const GITHUB_TOKEN_VARIABLES = ["GITHUB_TOKEN", "GH_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GH_ENTERPRISE_TOKEN"] as const;
