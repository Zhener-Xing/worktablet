-- Run once after schema.sql on an existing Daily installation.
START TRANSACTION;
INSERT INTO library_items (id,parent_id,kind,name,body,on_shelf,created_at,updated_at)
SELECT id,parent_id,'note',name,CONCAT_WS(CHAR(10,10),NULLIF(details,''),NULLIF(progress,'')),
       parent_id IS NULL AND NOT archived AND NOT completed,created_at,created_at
FROM projects ORDER BY sort_order,created_at;
INSERT INTO library_items (id,kind,body,position_json,created_at,updated_at)
SELECT id,'sticky',content,JSON_OBJECT('x',pos_x,'y',pos_y,'z',z_index,'color',color),created_at,updated_at
FROM sticky_notes;
COMMIT;
