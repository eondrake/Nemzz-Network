-- Lets players get a "You got NEBLOCK!" notification for gifts and giveaways.
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN ('friend_request','friend_accepted','message','friend_online','game_invite','room_invite','announcement','moderation','neblock'));
