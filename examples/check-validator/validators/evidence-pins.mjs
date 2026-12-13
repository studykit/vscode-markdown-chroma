export default {
  description: 'Require a nonempty git_refs pin for every cited repository on linked evidence pages.',
  validateDocument(document, context) {
    const findings = [];
    for (const link of document.links) {
      if (link.kind !== 'link' && link.kind !== 'ref') continue;
      const resolved = link.resolution;
      if (
        resolved.status !== 'found'
        || !resolved.path?.startsWith('evidence/')
        || resolved.fragmentStatus !== 'found'
        || resolved.startLine === undefined
        || resolved.endLine === undefined
      ) {
        continue;
      }

      const evidence = context.getDocument(resolved.path);
      if (!evidence) continue;

      const sectionText = evidence.sliceLines(resolved.startLine, resolved.endLine);
      const repos = [];
      for (const rawLine of sectionText.split(/\r?\n/)) {
        const match = /^\s*-\s+([A-Za-z0-9._-]+)\s*$/.exec(rawLine);
        if (match) repos.push(match[1]);
      }

      const gitRefs = evidence.frontmatter.git_refs;
      const validMap = !!gitRefs && typeof gitRefs === 'object' && !Array.isArray(gitRefs);
      const relatedLine = evidence.frontmatterLines.git_refs ?? evidence.frontmatterRange?.startLine ?? 1;

      for (const repo of repos) {
        const pin = validMap && Object.hasOwn(gitRefs, repo) ? gitRefs[repo] : undefined;
        if (typeof pin === 'string' && pin.trim().length > 0) continue;
        findings.push({
          ruleId: 'example.missing-pin',
          severity: 'error',
          path: document.path,
          line: link.line,
          column: link.column,
          message: `Evidence page "${evidence.path}" (#${resolved.anchor ?? ''}) cites repository "${repo}" without a nonempty git_refs pin.`,
          related: [
            {
              path: evidence.path,
              line: relatedLine,
              ...(resolved.anchor ? { anchor: resolved.anchor } : {}),
              message: `Add git_refs.${repo} in YAML frontmatter.`,
            },
          ],
        });
      }
    }
    return findings;
  },
};
