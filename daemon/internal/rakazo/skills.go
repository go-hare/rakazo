package rakazo

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

type stagedSkill struct {
	Name        string
	Description string
	SkillPath   string
}

func sanitizeSkillSlug(name string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(name)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else if r == ' ' || r == '/' || r == '.' {
			b.WriteRune('-')
		}
	}
	out := strings.Trim(b.String(), "-_")
	if out == "" {
		return "skill"
	}
	if len(out) > 64 {
		out = out[:64]
	}
	return out
}

func safeSkillRelPath(rel string) (string, bool) {
	cleaned := filepath.Clean(strings.ReplaceAll(strings.TrimSpace(rel), "\\", "/"))
	if cleaned == "" || cleaned == "." || filepath.IsAbs(cleaned) || strings.HasPrefix(cleaned, "..") {
		return "", false
	}
	return cleaned, true
}

// stageTurnSkills materializes the bot's mounted cloud skills into the session's
// isolated skills directory (<sessionDir>/skills/<slug>/SKILL.md) without touching
// the user's shared working directory.
func stageTurnSkills(sessionDir string, skills []TurnSkill) (string, []stagedSkill, error) {
	skillsDir := filepath.Join(sessionDir, "skills")
	// Always clear stale skills so unmounted skills do not linger across turns.
	if err := os.RemoveAll(skillsDir); err != nil {
		return "", nil, err
	}
	if len(skills) == 0 {
		return "", nil, nil
	}
	if err := os.MkdirAll(skillsDir, 0o700); err != nil {
		return "", nil, err
	}

	usedSlugs := make(map[string]int)
	staged := make([]stagedSkill, 0, len(skills))
	for _, skill := range skills {
		name := strings.TrimSpace(skill.Name)
		if name == "" || strings.TrimSpace(skill.Content) == "" {
			continue
		}
		baseSlug := sanitizeSkillSlug(name)
		slug := baseSlug
		if n := usedSlugs[baseSlug]; n > 0 {
			slug = fmt.Sprintf("%s-%d", baseSlug, n+1)
		}
		usedSlugs[baseSlug]++

		dir := filepath.Join(skillsDir, slug)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return "", nil, err
		}
		skillFile := filepath.Join(dir, "SKILL.md")
		if err := os.WriteFile(skillFile, []byte(skill.Content), 0o600); err != nil {
			return "", nil, err
		}
		if len(skill.Files) > 0 {
			keys := make([]string, 0, len(skill.Files))
			for k := range skill.Files {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			for _, rel := range keys {
				safeRel, ok := safeSkillRelPath(rel)
				if !ok || strings.EqualFold(safeRel, "SKILL.md") {
					continue
				}
				target := filepath.Join(dir, safeRel)
				if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
					continue
				}
				_ = os.WriteFile(target, []byte(skill.Files[rel]), 0o600)
			}
		}
		staged = append(staged, stagedSkill{
			Name:        name,
			Description: strings.TrimSpace(skill.Description),
			SkillPath:   skillFile,
		})
	}
	if len(staged) == 0 {
		return "", nil, nil
	}
	return skillsDir, staged, nil
}

func composeSystemWithSkills(baseSystem string, staged []stagedSkill) string {
	if len(staged) == 0 {
		return baseSystem
	}
	var b strings.Builder
	b.WriteString("## Mounted Skills\n")
	b.WriteString("The following skills are mounted for this bot. When a task matches a skill, read its `SKILL.md` file before acting:\n")
	for _, s := range staged {
		if s.Description != "" {
			fmt.Fprintf(&b, "- **%s** (`%s`): %s\n", s.Name, s.SkillPath, s.Description)
		} else {
			fmt.Fprintf(&b, "- **%s** (`%s`)\n", s.Name, s.SkillPath)
		}
	}
	section := strings.TrimSpace(b.String())
	if strings.TrimSpace(baseSystem) == "" {
		return section
	}
	return strings.TrimSpace(baseSystem) + "\n\n" + section
}
