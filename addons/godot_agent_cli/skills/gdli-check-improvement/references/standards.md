# Maintainer standards

These principles belong to the maintainer. An improvement cycle evaluates its candidate against the version at its trusted base. Changing a principle is a separate maintainer decision.

- **Preserve ordinary use.** Recording is local and optional. An unavailable recorder leaves command output, exit status and Godot behavior intact.
- **Keep evidence inspectable.** A conclusion points to frozen observations. Experiments, human corrections, decisions and later measurements preserve earlier interpretations.
- **Keep observation cheap.** Start with bounded summaries, expand named evidence on demand, and store only the metadata the workflow uses. Development metrics distinguish test and review activity.
- **Earn complexity.** Prefer removing a cause of friction, reusing a feature or clarifying an existing command. Added code, runtime dependencies, configuration and instructions need a measurable or reproducible benefit that justifies their ongoing cost.
- **Keep project knowledge with its owner.** Put a game's command semantics in its project. Shared GDLI behavior and reusable review workflows must make sense in another Godot project.
