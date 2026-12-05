//! Who may answer a Factory card: the roles a card can require, and how a
//! Bridge Cloud membership role ranks against them. Kept in step with
//! `cloud/src/factory.ts`.

/// Any person in the owner.
pub const MEMBER: &str = "member";
/// A team admin, or an organization admin or owner.
pub const MAINTAINER: &str = "maintainer";
/// An organization admin or owner.
pub const ADMIN: &str = "admin";

/// The roles a card may require, lowest first.
pub const REQUIRED: [&str; 3] = [MEMBER, MAINTAINER, ADMIN];

/// The rank a card's required role asks for; `None` for an unknown role.
pub fn required_rank(role: &str) -> Option<u8> {
    match role {
        MEMBER => Some(1),
        MAINTAINER => Some(2),
        ADMIN => Some(3),
        _ => None,
    }
}

/// The rank a Bridge Cloud membership role holds; 0 for one Bridge does
/// not know, which satisfies nothing.
pub fn held_rank(membership_role: &str) -> u8 {
    match membership_role {
        "member" => 1,
        "team_admin" => 2,
        "org_admin" | "org_owner" => 3,
        _ => 0,
    }
}

/// Whether `membership_role` satisfies `required`.
pub fn satisfies(membership_role: &str, required: &str) -> bool {
    required_rank(required).is_some_and(|needed| held_rank(membership_role) >= needed)
}
