# Who may do what in the cloud

Everything starts open. Each company decides what to tighten.

One function decides: `can()` in [`shared/cloud-projects/rights.ts`](../shared/cloud-projects/rights.ts).
It answers **yes**, **ask** (an admin has to say yes first) or **no**.

## What a company can choose

| Choice | Starts as | Can be |
|---|---|---|
| Who may use cloud | Everyone | Everyone, chosen teams, nobody |
| Set up projects | Everyone | Everyone, Ask first, Admins only |
| Add shared keys | Everyone | Everyone, Ask first, Admins only |
| Allow websites | Everyone | Everyone, Ask first, Admins only |
| Make groups | Everyone | Everyone, Ask first, Admins only |
| Use a larger computer | Everyone | Everyone, Ask first, Admins only |
| Use personal keys | On | On, Off |
| Blocked websites | None | A list. It wins over every project |

## What each person may do

An admin is an owner or admin of the organization. The admin of a team counts as one for that team's projects.

| | Member | Admin |
|---|---|---|
| Start a chat on a project | Yes, if cloud is on for them | Yes, unless cloud is off for everyone |
| Set up a project or change its setup | As chosen. A locked project: no | Yes |
| Add a shared key | As chosen | Yes |
| Replace a shared key | Their own: as chosen for adding one. Someone else's: ask, or no with "Admins only" | Yes |
| Remove a shared key | Their own: yes. Someone else's: ask, or no with "Admins only" | Yes |
| Allow a website | As chosen. A blocked one: no | Yes. A blocked one: no |
| Make a group | As chosen | Yes |
| Use a larger computer | As chosen | Yes |
| Use a key of their own | Yes, while personal keys are on | The same |
| Lock a project's setup | No | Yes |
| Remove a project or group | Their own: yes. Someone else's: ask | Yes |

## Rules behind the table

- **GitHub comes first.** Nothing here opens a repository that GitHub does not let the person open.
- **A team's project** is only for its members and the organization's admins.
- **A team can be stricter than the company, never looser.** What it chooses also holds for the teams inside it. The team's admin can make it stricter; only an admin of the organization can loosen it again.
- **You can always take your own things away:** projects, groups and keys you made, also after the rules changed. Giving a key a new value follows the rules.
- **Chosen teams** include the teams inside them. The organization's admins can use cloud too.
- **Nobody** means nobody, admins included. Projects can still be removed.
- **Blocking a website** blocks everything below it.
- **Credit is personal.** No choice here limits it.
- **A change counts within a minute**, and so does removing someone.
- **When rights cannot be checked, nothing new starts.** Work that is running goes on.
- **A choice that cannot be read counts as the strictest one.**
