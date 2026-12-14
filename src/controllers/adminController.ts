import { Request, Response } from "express";

import pool from '../db';

export const getInviteRequests = async (req: Request, resp: Response) => {
    try {
        const result = await pool.query(`
            SELECT request_id, name, email, status, invite_code, requested_at
            FROM invite_requests
            ORDER BY requested_at ASC
        `);

        resp.json(result.rows);

    } catch (error) {

        console.error(error);
        resp.status(500).json({
            error: "Unable to retrieve invite requests"
        });
    }
}

export const getDailyClicks = async (req: Request, resp: Response ) => {

    const {window} = req.query;
    try{

        const result = await pool.query(`
            WITH params AS (
                SELECT
                    (NOW() AT TIME ZONE 'America/Los_Angeles')::DATE AS today
            ),
                 date_range AS (
                     SELECT generate_series(
                                    CASE
                                        WHEN $1::INTEGER IS NULL THEN (
                SELECT MIN(
                    (clicked_at AT TIME ZONE 'America/Los_Angeles')::DATE
                )
                FROM tracking_clicks
            )
            ELSE today - ($1::INTEGER - 1)
                                        END,
                                    today,
                                    INTERVAL '1 day'
                                )::DATE AS day
            FROM params
                ),
                daily_clicks AS (
            SELECT
                (clicked_at AT TIME ZONE 'America/Los_Angeles')::DATE AS day,
                COUNT(*)::INTEGER AS clicks
            FROM tracking_clicks
                CROSS JOIN params
            WHERE (
                $1::INTEGER IS NULL
               OR clicked_at >= (
                (today - ($1::INTEGER - 1))::TIMESTAMP
                AT TIME ZONE 'America/Los_Angeles'
                )
                )
            GROUP BY day
                )
            SELECT
                TO_CHAR(d.day, 'YYYY-MM-DD') AS day,
    COALESCE(c.clicks, 0) AS clicks
            FROM date_range d
                LEFT JOIN daily_clicks c ON d.day = c.day
            ORDER BY d.day ASC;
        `, [window]);

        resp.json(result.rows);

    }catch(err){
        console.error(err);
        resp.status(500).json({
            error: "Unable to get daily clicks"
        });
    }
}

const ALL_PLATFORM_CLICKS = `
            select json_agg(t) from 
              ( SELECT
                pe.platform,
                COUNT(tc.published_event_id)::int AS click_count,
                ROUND(
                    COUNT(tc.published_event_id) * 100.0 /
                    NULLIF(SUM(COUNT(tc.published_event_id)) OVER (), 0),
                    1
                ) AS click_percentage
            FROM published_events pe
            LEFT JOIN tracking_clicks tc
                ON tc.published_event_id = pe.published_event_id
            GROUP BY pe.platform
            ORDER BY click_count DESC) t;
`;

const ALL_PLATFORM_CLICKS_30_DAYS = `
            select json_agg(t) from 
              ( SELECT
                pe.platform,
                COUNT(tc.published_event_id)::int AS click_count,
                ROUND(
                    COUNT(tc.published_event_id) * 100.0 /
                    NULLIF(SUM(COUNT(tc.published_event_id)) OVER (), 0),
                    1
                ) AS click_percentage
            FROM published_events pe
            LEFT JOIN tracking_clicks tc
                ON tc.published_event_id = pe.published_event_id
                    AND tc.clicked_at >= NOW() - INTERVAL '31 days'
            GROUP BY pe.platform
            ORDER BY click_count DESC) t;
`;

const PLATFORM_CLICKS_BY_USER = `
            select json_agg(t) from 
              (SELECT
                    pe.platform,
                    COUNT(tc.published_event_id)::int AS click_count,
                    ROUND(
                        COUNT(tc.published_event_id) * 100.0 /
                        NULLIF(
                            SUM(COUNT(tc.published_event_id)) OVER (),
                            0
                        ),
                        1
                    ) AS click_percentage
                FROM published_events pe
                JOIN events e
                    ON e.event_id = pe.event_id
                LEFT JOIN tracking_clicks tc
                    ON tc.published_event_id = pe.published_event_id
                WHERE e.user_id = $1
                GROUP BY pe.platform
                ORDER BY click_count DESC) t;
        
`;


const PLATFORM_CLICKS_BY_USER_30_DAYS = `
            select json_agg(t) from 
              (SELECT
                    pe.platform,
                    COUNT(tc.published_event_id)::int AS click_count,
                    ROUND(
                        COUNT(tc.published_event_id) * 100.0 /
                        NULLIF(
                            SUM(COUNT(tc.published_event_id)) OVER (),
                            0
                        ),
                        1
                    ) AS click_percentage
                FROM published_events pe
                JOIN events e
                    ON e.event_id = pe.event_id
                LEFT JOIN tracking_clicks tc
                    ON tc.published_event_id = pe.published_event_id
                        AND tc.clicked_at >= NOW() - INTERVAL '31 days'
               WHERE e.user_id = $1
                GROUP BY pe.platform
                ORDER BY click_count DESC) t;
        
`;
export const getPlatformClicks = async (req: Request, resp: Response) => {
    const { user_id } = req.params;
    const { window } = req.query;

    try {
        let result = null;
        if(user_id){
            result = await pool.query(window? PLATFORM_CLICKS_BY_USER_30_DAYS : PLATFORM_CLICKS_BY_USER, [user_id]);
        }else{
            result = await pool.query(window ? ALL_PLATFORM_CLICKS_30_DAYS: ALL_PLATFORM_CLICKS);
        }

        resp.json(result.rows[0].json_agg);

    } catch (error) {

        console.error(error);
        resp.status(500).json({
            error: "Unable to retrieve clicks"
        });
    }
}

const EVENT_CLICKS_BY_USER = `
    SELECT
        e.event_id,
        e.title,
        e.start_datetime::date AS event_date,
        COUNT(c.click_id) AS clicks
    FROM events e
      JOIN published_events pe on e.event_id = pe.event_id
    LEFT JOIN tracking_clicks c
       ON c.published_event_id = pe.published_event_id
    WHERE e.user_id = $1
      AND pe.date_published >= NOW() - INTERVAL '31 days'
    GROUP BY
        e.event_id,
        e.title,
        e.start_datetime
    ORDER BY clicks DESC
    LIMIT 10;
`;

const EVENT_CLICKS_BY_USER_30_DAYS = `
    SELECT
        e.event_id,
        e.title,
        e.start_datetime::date AS event_date,
        COUNT(c.click_id) AS clicks
    FROM events e
      JOIN published_events pe on e.event_id = pe.event_id
    JOIN tracking_clicks c
       ON c.published_event_id = pe.published_event_id
           AND c.clicked_at >= NOW() - INTERVAL '30 days'
           AND pe.date_published >= NOW() - INTERVAL '31 days'
    WHERE e.user_id = $1
    GROUP BY
        e.event_id,
        e.title,
        e.start_datetime
    ORDER BY clicks DESC
    LIMIT 10;
`;

const ALL_EVENT_CLICKS = `
    SELECT
        e.event_id,
        e.title,
        e.start_datetime::date AS event_date,
        COUNT(c.click_id) AS clicks
    FROM events e
      JOIN published_events pe on e.event_id = pe.event_id
    JOIN tracking_clicks c
        ON c.published_event_id = pe.published_event_id
    GROUP BY
        e.event_id,
        e.title,
        e.start_datetime
    ORDER BY clicks DESC
    LIMIT 10;
`;

const ALL_EVENT_CLICKS_30_DAYS = `
    SELECT
        e.event_id,
        e.title,
        e.start_datetime::date AS event_date,
        COUNT(c.click_id) AS clicks
    FROM events e
      JOIN published_events pe on e.event_id = pe.event_id
    LEFT JOIN tracking_clicks c
        ON c.published_event_id = pe.published_event_id
            AND c.clicked_at >= NOW() - INTERVAL '30 days'
            AND pe.date_published >= NOW() - INTERVAL '31 days'
    GROUP BY
        e.event_id,
        e.title,
        e.start_datetime
    ORDER BY clicks DESC
    LIMIT 10;
`;

export const getEventClickTotals = async (req: Request, resp: Response) => {
    const { user_id } = req.params;
    const { window } = req.query;

    try {
        let result = null;
        if(user_id){
            result = await pool.query(window? EVENT_CLICKS_BY_USER_30_DAYS : EVENT_CLICKS_BY_USER, [user_id]);
        }else{
            result = await pool.query(window ? ALL_EVENT_CLICKS_30_DAYS : ALL_EVENT_CLICKS);
        }

        resp.json(result.rows);

    } catch (error) {

        console.error(error);
        resp.status(500).json({
            error: "Unable to retrieve clicks"
        });
    }
}

export const getProOrders = async (req: Request, resp: Response) => {
    try {
        const result = await pool.query(`
            SELECT o.*, e.image, e.title, e.start_datetime, u.first_name, u.last_name, u.email
            FROM promote_orders o
                     left join events e on e.event_id = o.event_id
                     left join users u on u.user_id = e.user_id
            WHERE o.promote_selection  = 'PRO'
            AND e.deleted_at is NULL
            AND e.start_datetime >= NOW()
            ORDER BY o.created_at ASC
        `);
        resp.json(result.rows);

    } catch (error) {

        console.error(error);
        resp.status(500).json({
            error: "Unable to retrieve PRO orders"
        });
    }
}

export const getProOrdersCount = async (req: Request, resp: Response) => {
    try {
        const result = await pool.query(`
            SELECT count(o.*)
            FROM promote_orders o
                     JOIN events e on e.event_id = o.event_id
            WHERE o.promote_selection  = 'PRO'
              AND o.order_fulfilled_at is NULL
              AND e.deleted_at is NULL
              AND e.start_datetime >= NOW()
        `);
        resp.json(result.rows[0]);

    } catch (error) {

        console.error(error);
        resp.status(500).json({
            error: "Unable to retrieve PRO orders count"
        });
    }
}

export const fulfillProOrder = async (req: Request, resp: Response) => {
    const { order_id } = req.body;
    try {
        const result = await pool.query(`
            UPDATE promote_orders
            SET order_fulfilled_at = NOW()
            WHERE order_id = $1
        `,
            [order_id]);
        resp.json(result.rows);

    } catch (error) {

        console.error(error);
        resp.status(500).json({
            error: "Unable to update PRO orders"
        });
    }
}

export const updateFulfillmentLog = async (req: Request, resp: Response) => {
    const {event_id, order_id, worker_user_id} = req.body;

    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        // record/update the individual platform fulfillment
        await client.query(`
            INSERT INTO fulfillment_log (
                order_id,
                worker_user_id
            )
            VALUES ($1, $2)
                ON CONFLICT (order_id, worker_user_id)
                DO UPDATE SET
                last_updated_at = NOW();
        `,
            [order_id, worker_user_id]);

        // determine whether anything remains
        const result = await client.query(
            `
        SELECT COUNT(*)::int AS remaining
        FROM published_events
        WHERE event_id = $1
          AND status != 'submitted'
        `,
            [event_id]
        );

        if (result.rows[0].remaining === 0) {
            await client.query(
                `
            UPDATE promote_orders
            SET
                order_fulfilled_at = NOW(),
                order_fulfilled_by = $1
            WHERE order_id = $2
              AND order_fulfilled_at IS NULL
            `,
                [worker_user_id, order_id]
            );
        }

        await client.query("COMMIT");
        resp.json(result.rows);

    } catch (error) {
        await client.query("ROLLBACK");

        console.error(error);
        resp.status(500).json({
            error: "Unable to update fulfillment log"
        });
    } finally {
        client.release();
    }
}
