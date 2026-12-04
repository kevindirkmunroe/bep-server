import { Request, Response } from "express";
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { v4 as uuidv4 } from 'uuid';

import pool from '../db';
import {scrapeFacebookEvent} from "../data/facebookScraper";
import {PoolClient} from "pg";

export const SUPPORTED_PLATFORMS = ["funcheapsf", "visitoakland", "sfstation", "indybay", "dothebay",
    "eastbaymagazine", "eastbaytimes", "patch", "metrosiliconvalley", "sfweekly", "bayarearegistry"];

const {
    AWS_REGION,
    AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY,
    AWS_BUCKET_NAME
} = process.env;

if (
    !AWS_REGION ||
    !AWS_ACCESS_KEY_ID ||
    !AWS_SECRET_ACCESS_KEY ||
    !AWS_BUCKET_NAME
) {
    throw new Error("Missing AWS S3 environment configuration");
}
// Initialize the Amazon S3 Client using SDK v3
const s3Client = new S3Client({
    region: AWS_REGION,
    credentials: {
        accessKeyId: AWS_ACCESS_KEY_ID,
        secretAccessKey: AWS_SECRET_ACCESS_KEY,
    },
});

export const importUserEventFromFacebook = async( req: Request, resp: Response) => {
        const { facebookEventUrl } = req.body || {};

        if (!facebookEventUrl) {
            return resp.status(400).json({ error: "facebookEventUrl is required" });
        }

        const fbEvent = await scrapeFacebookEvent(facebookEventUrl);

        if (!fbEvent) {
            return resp.status(404).json({
                error: "No event data found for this Facebook URL"
            });
        }

        const importedEvent = {
            title: fbEvent.name || "",
            description: fbEvent.description || "",
            start_datetime: fbEvent.startTime || "",
            location_name: fbEvent.location?.name || "",
            address: fbEvent.address || "",
            website: facebookEventUrl,
            image: fbEvent.imageUrl || ""
        };

    resp.json({ data: importedEvent, raw: fbEvent });
}

export const importUserEventFromEventbrite = async (req: Request, resp: Response) => {
    try {
        const url = req.query.url as string;

        const response = await fetch(url, {
            headers: {
                "User-Agent": "Mozilla/5.0"
            }
        });
        const html = await response.text();

        const matches = html.matchAll(
            /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/g
        );

        let eventJsonLd = null;

        for (const match of matches) {
            try {
                const data = JSON.parse(match[1]);

                const EVENTBRITE_EVENT_TYPES = ["Event", "SocialEvent"];
                if (EVENTBRITE_EVENT_TYPES.includes(data?.["@type"])){
                    eventJsonLd = data;
                    break;
                }

                if (Array.isArray(data)) {
                    const event = data.find(
                        item => item?.["@type"] === "Event" || item?.["@type"] === "SocialEvent"
                    );

                    if (event) {
                        eventJsonLd = event;
                        break;
                    }
                }
            } catch (err) {
                console.warn("Invalid JSON-LD block");
            }
        }

        if (!eventJsonLd) {
            return resp.status(404).json({
                error: "Event JSON-LD not found"
            });
        }

        resp.json(eventJsonLd);
    } catch (err) {
        console.error(err);
        resp.status(500).json({
            error: "Failed to import Eventbrite event"
        });
    }
}

async function findDuplicateEvent(
    client: PoolClient,
    event: any,
    userId: string
): Promise<string | null> {

    const result = await client.query(
        `SELECT event_id
         FROM events
         WHERE title = $1
           AND start_datetime = $2
           AND user_id = $3
           AND deleted_at is NULL
         LIMIT 1`,
        [event.title, event.start_datetime, userId]
    );

    return result.rows.length > 0
        ? result.rows[0].event_id
        : null;
}

export const createOneEvent = async (userId: string, event: any, client: PoolClient) : Promise<string> => {

    const {title, description, start_datetime, end_datetime, location_name, address,
        price, image, tags, name, email, zip, category, imported_from,
        organization, website, phone} = event;

    const dupEventId = await findDuplicateEvent(client, event, userId);
    if(dupEventId){
        throw new Error(`Duplicate Event found: ${dupEventId}`);
    }

    const ts = new Date();
    const result = await client.query(`
                    INSERT INTO events (user_id, title, description, start_datetime, end_datetime, location_name, address, price,
                                       image, tags, created_at, updated_at, name, email, zip, category, imported_from, organization, website, phone)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
                    RETURNING event_id
            `,
        [userId, title, description, start_datetime, end_datetime, location_name, address, price, image, tags, ts, ts, name, email, zip, category, imported_from, organization, website, phone]
    );

    const event_id = result.rows[0].event_id;

    for (const platform of SUPPORTED_PLATFORMS) {
        await client.query(`
                        INSERT INTO published_events (event_id, platform, status, tracking_code)
                        VALUES ($1, $2, 'not_started', nextval('tracking_code_seq'));
                `,
            [event_id, platform]
        );
    }
    // Special case: Airhorn Calendar is automatically published.
    await client.query(`
                        INSERT INTO published_events (event_id, platform, status, tracking_code, published_url, external_url)
                        VALUES ($1, 'airhorn_calendar', 'submitted', nextval('tracking_code_seq'), 'https://calendar.airhorn.events', $2);
                `,
        [event_id, website]
    );

    return event_id;
}

export const createUserEvent= async( req: Request, resp: Response) => {

    const userId = req.params.userId;
    const client = await pool.connect();

    // Transaction creates event and published event...
    await client.query('BEGIN');
    try {

        const event_id = await createOneEvent(userId as string, req.body, client);

        await client.query("COMMIT");
        resp.status(201).json({
            event_id: event_id
        })

    } catch (err) {
        await client.query('ROLLBACK');
        console.error(err);
        resp.status(500).json({ error: `Failed to create event: ${err}`});
    }finally {
        client.release();   // ✅ ALWAYS release
    }
}

export const cloneUserEvent = async( req: Request, resp: Response) => {
    const eventId = req.params.eventId;
    const {start_date} = req.body || {};
    const client = await pool.connect();
    await client.query('BEGIN');

    try{
        const result = await client.query(`
            INSERT INTO events (
                event_id,
                user_id,
                title,
                description,
                start_datetime,
                location_name,
                address,
                price,
                category,
                created_at,
                updated_at,
                image,
                tags,
                name,
                email,
                website,
                organization,
                phone, 
                zip,
                deleted_at
            )
            SELECT
                gen_random_uuid() as event_id,
                user_id,
                title || ' (Copy)',
                description,
                (CURRENT_DATE + INTERVAL '1 day'),
                location_name,
                address,
                price,
                category,
                NOW(),
                NOW(),
                image,
                tags,
                name,
                email,
                website,
                organization,
                phone,
                zip, 
                deleted_at
            FROM events
            WHERE event_id = $1
            RETURNING event_id, website
            `,
            [eventId]
            ,
        );

        if(result.rowCount === 0){
            resp.status(400).json({error: "Event was not cloned."});
        }
        const cloneId = result.rows[0].event_id;
        const website = result.rows[0].website;

        for (const platform of SUPPORTED_PLATFORMS) {
            await client.query(`
                        INSERT INTO published_events (event_id, platform, status, tracking_code, external_url)
                        VALUES ($1, $2, 'not_started', nextval('tracking_code_seq'), $3)
                `,
                [cloneId, platform, website]
            );
        }

        if(start_date){
            await client.query(
                `UPDATE events 
                SET start_datetime = $1
                WHERE event_id = $2`,
                [start_date, cloneId]
            )
        }

        // Special case: Airhorn Calendar is automatically published.
        await client.query(`
                        INSERT INTO published_events (event_id, platform, status, tracking_code, published_url, external_url)
                        VALUES ($1, 'airhorn_calendar', 'submitted', nextval('tracking_code_seq'), 'https://calendar.airhorn.events', $2);
                `,
            [cloneId, website]
        );

        await client.query("COMMIT");

        resp.status(201).json(result.rows[0]);
    }catch(err){
        await client.query('ROLLBACK');
        console.log(`cloning failed: ${err}`);
        return resp.status(500).json({err});
    }finally {
        client.release();   // ✅ ALWAYS release
    }
}

export const setCalendarVisibility = async(req: Request, resp: Response)=> {
    const eventId = req.params.eventId;
    const {isHiddenFromCalendar} = req.body;

    try{
        const result = await pool.query(`UPDATE events
           SET hidden_from_calendar = $1 WHERE event_id = $2`, [isHiddenFromCalendar, eventId]);
        resp.status(200).json({result: "success"});
    }catch(err){
        console.error(err);
        resp.status(500).json({ error: "Failed to update Calendar visible state" });
    }
}

export const updateUserEvent = async( req: Request, resp: Response) => {
    const eventId = req.params.eventId;
    const fields = req.body;

    const keys = Object.keys(fields);
    const values = Object.values(fields);

    const setClause = keys
        .map((key, i) => `${key} = $${i + 1}`)
        .join(", ");

    const client = await pool.connect();

    try {
        const result = await client.query(`
                    UPDATE events
                    SET ${setClause},
                        updated_at = NOW()
                    WHERE event_id = $${keys.length + 1} RETURNING *
            `,
            [...values, eventId]
            ,
        );

        if (result.rows.length === 0) {
            return resp.status(404).json({error: "Event not found"});
        }
        resp.status(200).json(result.rows[0]);
    }catch(err){
        console.error(err);
        resp.status(500).json({ error: "Failed to update event" });
    }finally {
        client.release();   // ✅ ALWAYS release
    }
}

export const deleteUserEvent= async( req: Request, resp: Response) => {
    const eventId = req.params.eventId;
    const client = await pool.connect();

    try{
        await client.query(`
                    UPDATE events
                    SET deleted_at = NOW()
                    WHERE event_id = $1
                      AND deleted_at IS NULL;`,
            [eventId]
        );

        resp.status(204).json({
            message: "Event deleted", data: req.body
        });
    }catch(err){
        console.error(err);
        resp.status(500).json({ error: "Failed to delete event" });
    }finally {
        client.release();   // ✅ ALWAYS release
    }
}

export const getUserEvents = async( req: Request, resp: Response) => {
    const userId = req.params.userId;
    if(!userId){
        return resp.status(400).json({
            "error": "user id is required"
        });
    }

    const query = `
        SELECT
            e.event_id,
            e.title,
            e.description,
            TO_CHAR(e.start_datetime, 'YYYY-MM-DD HH24:MI:SS') AS start_datetime,
            TO_CHAR(e.end_datetime, 'YYYY-MM-DD HH24:MI:SS') AS end_datetime,
            e.location_name,
            e.address,
            e.price,
            e.image,
            e.name,
            e.website,
            e.email,
            e.organization,
            e.phone,
            e.category,
            e.zip,
            e.imported_from,
            e.hidden_from_calendar,
            COALESCE(
                    json_agg(
                            json_build_object(
                                    'platform', p.platform,
                                    'status', p.status,
                                    'external_url', p.external_url,
                                    'published_url', p.published_url,
                                    'date_published', p.date_published,
                                    'tracking_code', p.tracking_code
                                )
                        ) FILTER (WHERE p.platform IS NOT NULL),
                    '[]'
                ) AS platforms,

            (o.payment_completed_at IS NOT NULL) AS is_locked,
            o.promote_selection

        FROM events e

                 LEFT JOIN published_events p
                           ON e.event_id = p.event_id

                 LEFT JOIN promote_orders o
                           ON o.event_id = e.event_id

        WHERE e.user_id = $1
          AND e.deleted_at IS NULL

        GROUP BY
            e.event_id,
            o.payment_completed_at,
            o.promote_selection

        ORDER BY e.start_datetime DESC;
    `
    const result = await pool.query(query, [
        userId
    ]);

    if (result.rows.length === 0) {
        return resp.status(404).json({
            error: `No events found for user id: ${userId}`,
        });
    }

    return resp.status(200).json({
        userId,
        count: result.rows.length,
        data: result.rows,
    });
};

/**
 * @route   POST /events/upload-url
 * @desc    Generate a presigned S3 URL to directly upload an event image
 */
export const getS3UploadUrl = async (req: Request, resp: Response) => {
    try {
        const { filename, contentType } = req.body;

        // 1. Validate that input fields exist
        if (!filename || !contentType) {
            return resp.status(400).json({
                message: 'Missing required payload parameters: filename and contentType are required.'
            });
        }

        // 2. Security Check: Restrict file types strictly to standard images
        const allowedMimeTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
        if (!allowedMimeTypes.includes(contentType)) {
            return resp.status(400).json({
                message: 'Invalid file type. Only JPEG, PNG, WEBP, and GIF images are allowed.'
            });
        }

        // 3. Extract file extension safely and generate a unique key
        const fileExtension = filename.split('.').pop();
        const uniqueKey = `events/${uuidv4()}.${fileExtension}`;

        // 4. Set up S3 Command Configuration
        const commandParams = {
            Bucket: process.env.AWS_BUCKET_NAME,
            Key: uniqueKey,
            ContentType: contentType, // Must match frontend axios header exactly
        };

        const command = new PutObjectCommand(commandParams);

        // 5. Generate a presigned URL valid for 5 minutes (300 seconds)
        const presignedUrl = await getSignedUrl(s3Client, command, { expiresIn: 300 });

        // 6. Return response matching your frontend destructuring pattern
        return resp.status(200).json({
            url: presignedUrl,
            key: uniqueKey,
        });

    } catch (error) {
        console.error('Error creating S3 presigned URL:', error);
        return resp.status(500).json({
            message: 'Internal server error while generating upload credentials.'
        });
    }
}
